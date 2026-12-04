import { useEffect, useRef, useState, type FormEvent } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useSearchParams } from 'react-router';
import { AlertCircle, ArrowDownLeft, ArrowDownToLine, ArrowRight, ChevronDown, ChevronLeft, ChevronRight, Plus, RefreshCw, RotateCcw, Search, X } from 'lucide-react';
import { api, type FinancePayment, type FinanceSale, type User } from '../../api/client';
import type { FinanceLedgerFilters, FinanceLedgerGroup, FinanceLedgerTotals, FinanceManualPayment, ManualEntryType } from '../../api/finance-manual.types';
import { countAppliedFilters, FilterButton, FilterPanel, useFilterPanel } from '../../components/FilterPanel';
import { WorkspaceLayout } from '../../components/WorkspaceLayout';
import { usePermissions } from '../permissions/usePermissions';
import { FinanceManualEntryDialog, canCreateManualEntry } from './FinanceManualEntryDialog';
import { FinanceManualInstallmentDialog } from './FinanceManualInstallmentDialog';
import { FinancePaymentModal } from './FinancePaymentModal';
import { FinanceReceiptDialog } from './FinanceReceiptDialog';
import { companyToday, currency, methodName, methodOptions, shortDate } from './finance-utils';
import './finance.css';

const PAGE_SIZE = 20;
const emptyFilters = (): FinanceLedgerFilters => ({ dateBasis: 'POSTED', settlement: 'ALL', overdue: 'ALL', type: 'ALL' });
function linkedFilters(params: URLSearchParams): FinanceLedgerFilters {
  const orderCode = params.get('pedido') ?? '';
  return /^\d{5}$/.test(orderCode) ? { ...emptyFilters(), orderCode } : emptyFilters();
}

type Row =
  | { kind: 'SALE'; group: Extract<FinanceLedgerGroup, { kind: 'SALE' }>; payment: FinancePayment }
  | { kind: 'MANUAL'; group: Extract<FinanceLedgerGroup, { kind: 'MANUAL' }>; payment: FinanceManualPayment };
type Detail = { kind: 'SALE'; saleId: string; installmentId: string }
  | { kind: 'MANUAL'; installmentId: string; action?: 'settle' };
type Toast = { message: string; installmentId?: string };

function rows(group: FinanceLedgerGroup): Row[] {
  return group.kind === 'SALE'
    ? group.payments.map((payment) => ({ kind: 'SALE', group, payment }))
    : group.installments.map((payment) => ({ kind: 'MANUAL', group, payment }));
}

function EntryType({ type }: { type: ManualEntryType }) {
  return <span className={'finance-type finance-type--' + type.toLowerCase()}>{type === 'REVENUE' ? 'Receita' : 'Despesa'}</span>;
}

function PaymentStatus({ row }: { row: Row }) {
  const { payment } = row;
  const label = payment.isOverdue ? (row.kind === 'SALE' ? 'Vencido' : 'Vencida')
    : payment.settlement === 'PAID' ? (row.kind === 'SALE' ? 'Recebido' : row.group.type === 'EXPENSE' ? 'Paga' : 'Recebida')
    : payment.settlement === 'PARTIAL' ? 'Parcial' : 'Pendente';
  return <span className={'finance-status finance-status--' + (payment.isOverdue ? 'overdue' : payment.settlement.toLowerCase())}>{label}</span>;
}

function paymentLabel(row: Row) {
  if (row.kind === 'MANUAL') return 'Parcela ' + row.payment.number + '/' + row.group.installmentCount;
  return row.payment.number === 1 ? 'Recebimento' : 'Recebimento ' + row.payment.number;
}

const DUE_WINDOW_DAYS = 120;
const dayNumber = (iso: string) => Date.parse(iso + 'T00:00:00Z') / 86_400_000;
function DueCell({ payment, today }: { payment: Row['payment']; today?: string }) {
  if (!payment.dueOn) return <span className="finance-due">Sem vencimento</span>;
  if (!today || payment.settlement === 'PAID') return <span className="finance-due">{shortDate(payment.dueOn)}</span>;
  const days = dayNumber(payment.dueOn) - dayNumber(today);
  const tone = payment.isOverdue ? 'late' : days < 7 ? 'urgent' : days < 30 ? 'close' : days < 60 ? 'near' : 'far';
  const fill = tone === 'late' ? 100 : Math.max(6, Math.min(100, (1 - days / DUE_WINDOW_DAYS) * 100));
  const label = days < 0 ? 'Venceu há ' + -days + (days === -1 ? ' dia' : ' dias') : days === 0 ? 'Vence hoje' : 'Vence em ' + days + (days === 1 ? ' dia' : ' dias');
  return <span className={'finance-due-meter finance-due-meter--' + tone}>
    <span className={tone === 'late' ? 'finance-due finance-due--late' : 'finance-due finance-due-meter__date'}>{shortDate(payment.dueOn)}</span>
    <span className="finance-due-meter__track" aria-hidden="true"><span style={{ width: fill + '%' }} /></span>
    <small>{label}</small>
  </span>;
}

function LedgerTotals({ type, totals }: { type: ManualEntryType; totals: FinanceLedgerTotals }) {
  return <div className="finance-ledger-totals__card">
    <div><EntryType type={type} /><span>{totals.paymentCount} {totals.paymentCount === 1 ? 'parcela' : 'parcelas'}</span></div>
    <dl>
      <div><dt>Valor original</dt><dd>{currency(totals.originalAmount)}</dd></div>
      <div><dt>Baixado</dt><dd>{currency(totals.paidAmount)}</dd></div>
      <div><dt>Em aberto</dt><dd>{currency(totals.remainingAmount)}</dd></div>
      <div><dt>Vencido</dt><dd>{currency(totals.overdueAmount)}</dd></div>
    </dl>
  </div>;
}

export function FinancePage({ user }: { user: User }) {
  const queryClient = useQueryClient();
  const [companyId, setCompanyId] = useState(() => sessionStorage.getItem('gestaonf.companyId') ?? '');
  const [params, setParams] = useSearchParams();
  const [draft, setDraft] = useState<FinanceLedgerFilters>(() => linkedFilters(params));
  const [applied, setApplied] = useState<FinanceLedgerFilters>(() => linkedFilters(params));
  const [filterError, setFilterError] = useState('');
  const filterPanel = useFilterPanel();
  const [cursors, setCursors] = useState<(string | null)[]>([null]);
  const [pageIndex, setPageIndex] = useState(0);
  const [selected, setSelected] = useState<Detail | null>(null);
  const [receiving, setReceiving] = useState<{ sale: FinanceSale; payment: FinancePayment } | null>(null);
  const [creating, setCreating] = useState(false);
  const [toast, setToast] = useState<Toast | null>(null);
  const launch = useRef<HTMLButtonElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const returnFocus = useRef(false);
  const companies = useQuery({ queryKey: ['companies'], queryFn: api.companies });
  const access = usePermissions(companyId);
  const eligible = companies.data?.filter(canCreateManualEntry) ?? [];
  const profile = useQuery({ queryKey: ['company', companyId], queryFn: () => api.company(companyId), enabled: !!companyId && access.can('finance.access') });
  const today = profile.data ? companyToday(profile.data.timezone) : undefined;

  useEffect(() => {
    if (!companies.data || companies.data.some((item) => item.id === companyId)) return;
    setCompanyId(companies.data.find((item) => item.permissions.includes('finance.access'))?.id ?? '');
  }, [companies.data, companyId]);
  useEffect(() => { if (companyId) sessionStorage.setItem('gestaonf.companyId', companyId); }, [companyId]);
  useEffect(() => {
    if (!params.has('pedido')) return;
    const next = linkedFilters(params);
    setDraft(next);
    setApplied(next);
    setCursors([null]);
    setPageIndex(0);
    setParams((previous) => { const updated = new URLSearchParams(previous); updated.delete('pedido'); return updated; }, { replace: true });
  }, [params, setParams]);
  useEffect(() => {
    if (!toast || toast.installmentId) return;
    const timer = window.setTimeout(() => setToast(null), 5000);
    return () => window.clearTimeout(timer);
  }, [toast]);
  useEffect(() => {
    if (!creating && returnFocus.current) {
      returnFocus.current = false;
      (launch.current ?? heading.current)?.focus({ preventScroll: true });
    }
  }, [creating, companyId]);

  const cursor = cursors[pageIndex] ?? null;
  const list = useQuery({
    queryKey: ['finance-ledger', companyId, applied, cursor], queryFn: () => api.financeLedger(companyId, applied, cursor, PAGE_SIZE),
    enabled: !!companyId && access.can('finance.access'),
  });
  const summary = useQuery({
    queryKey: ['finance-ledger-summary', companyId, applied], queryFn: () => api.financeLedgerSummary(companyId, applied),
    enabled: !!companyId && access.can('finance.access'),
  });
  const logout = useMutation({ mutationFn: api.logout, onSuccess: () => { sessionStorage.removeItem('gestaonf.companyId'); queryClient.clear(); window.location.assign('/financeiro'); } });

  function resetPage() { setCursors([null]); setPageIndex(0); }
  function clearFilters() {
    setDraft(emptyFilters());
    setApplied(emptyFilters());
    resetPage();
    setFilterError('');
  }
  function changeCompany(next: string) {
    setCompanyId(next);
    clearFilters();
    setSelected(null);
    setReceiving(null);
    setToast(null);
  }
  function changeDraft<K extends keyof FinanceLedgerFilters>(key: K, value: FinanceLedgerFilters[K]) {
    setDraft((current) => ({ ...current, [key]: value }));
    if (filterError) setFilterError('');
  }
  function applyFilters(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const orderCode = draft.orderCode?.trim() ?? '';
    const paycode = draft.paycode?.trim() ?? '';
    if (orderCode && !/^\d{5}$/.test(orderCode)) { setFilterError('O número do pedido deve ter cinco dígitos.'); return; }
    if (paycode && !/^\d{4}$/.test(paycode)) { setFilterError('O código do pagamento deve ter quatro dígitos.'); return; }
    if (draft.dateFrom && draft.dateTo && draft.dateFrom > draft.dateTo) { setFilterError('A data inicial deve ser anterior à data final.'); return; }
    setApplied({ ...draft, search: draft.search?.trim() || undefined, orderCode: orderCode || undefined, paycode: paycode || undefined,
      workOrderNumber: draft.workOrderNumber?.trim() || undefined, dateFrom: draft.dateFrom || undefined, dateTo: draft.dateTo || undefined });
    resetPage();
    setFilterError('');
  }
  function nextPage() {
    if (!list.data?.nextCursor) return;
    const next = list.data.nextCursor;
    setCursors((current) => [...current.slice(0, pageIndex + 1), next]);
    setPageIndex((value) => value + 1);
  }
  function refreshLedger(target: string) {
    void queryClient.invalidateQueries({ queryKey: ['finance-ledger', target] });
    void queryClient.invalidateQueries({ queryKey: ['finance-ledger-summary', target] });
  }
  function saleChanged(message: string) {
    setToast({ message });
    refreshLedger(companyId);
    void queryClient.invalidateQueries({ queryKey: ['finance-receivables', companyId] });
    void queryClient.invalidateQueries({ queryKey: ['finance-summary', companyId] });
  }
  function closeCreation() {
    returnFocus.current = true;
    setCreating(false);
  }
  function created(target: string, installmentId: string) {
    if (target !== companyId) changeCompany(target);
    else resetPage();
    refreshLedger(target);
    setToast({ message: 'Lançamento registrado.', installmentId });
    closeCreation();
  }
  function open(row: Row) {
    setSelected(row.kind === 'SALE'
      ? { kind: 'SALE', saleId: row.group.saleId, installmentId: row.payment.installmentId }
      : { kind: 'MANUAL', installmentId: row.payment.installmentId });
  }
  function settle(row: Row) {
    if (row.kind === 'SALE') setReceiving({ sale: row.group, payment: row.payment });
    else setSelected({ kind: 'MANUAL', installmentId: row.payment.installmentId, action: 'settle' });
  }
  function canSettle(row: Row) {
    return row.payment.settlement !== 'PAID' && access.can(row.kind === 'SALE' ? 'finance.receive' : 'finance.manual_settle');
  }
  const activeFilterCount = countAppliedFilters(applied, emptyFilters());
  const count = (summary.data?.revenue.paymentCount ?? 0) + (summary.data?.expense.paymentCount ?? 0);
  const allGroups = list.data?.items ?? [];

  return <WorkspaceLayout user={user} companies={companies.data} companyId={companyId} onCompanyChange={changeCompany} onLogout={() => logout.mutate()} loggingOut={logout.isPending} className="finance-workspace">
    <main id="workspace-main" className="finance-main" tabIndex={-1}>
      <h1 className="sr-only">Financeiro</h1>
      <section className="finance-ledger" aria-labelledby="finance-ledger-heading">
        <div className="finance-ledger__heading">
          <div><span className="finance-ledger__accent" /><div><h2 id="finance-ledger-heading" ref={heading} tabIndex={-1}>Lançamentos</h2>
            {summary.isPending ? <p role="status">Carregando resumo...</p> : <p>{count} {count === 1 ? 'parcela' : 'parcelas'}</p>}
          </div><FilterButton control={filterPanel} count={activeFilterCount} /></div>
          <div className="finance-ledger__tools">
            <button type="button" className="finance-refresh" onClick={() => { void list.refetch(); void summary.refetch(); }}
              disabled={list.isFetching || summary.isFetching || !companyId}><RefreshCw size={15} className={list.isFetching || summary.isFetching ? 'is-spinning' : ''} /> Atualizar</button>
            {!!eligible.length && <button ref={launch} type="button" className="button button--primary" onClick={() => setCreating(true)}><Plus size={16} /> Lançar valor</button>}
          </div>
        </div>
        {summary.data && <section className="finance-ledger-totals" aria-label="Resumo do Financeiro">
          <LedgerTotals type="REVENUE" totals={summary.data.revenue} /><LedgerTotals type="EXPENSE" totals={summary.data.expense} />
        </section>}
        {summary.isError && <p className="finance-ledger__warning" role="alert">Não foi possível carregar o resumo. <button type="button" onClick={() => void summary.refetch()}>Tentar novamente</button></p>}
        <FilterPanel control={filterPanel}><div className="finance-filters"><form onSubmit={applyFilters}>
          <div className="finance-filters__fields">
            <div className="finance-filters__row">
              <label className="finance-field finance-field--search"><span>Cliente/Recebedor</span><span className="finance-input-icon"><Search size={15} /><input value={draft.search ?? ''} onChange={(event) => changeDraft('search', event.target.value)} placeholder="Buscar pelo nome" maxLength={100} /></span></label>
              <label className="finance-field finance-field--sm"><span>Tipo</span><span className="finance-native-select"><select value={draft.type} onChange={(event) => changeDraft('type', event.target.value === 'REVENUE' || event.target.value === 'EXPENSE' ? event.target.value : 'ALL')}><option value="ALL">Todos</option><option value="REVENUE">Receita</option><option value="EXPENSE">Despesa</option></select><ChevronDown size={15} /></span></label>
              <label className="finance-field finance-field--xs"><span>Nº do pedido</span><input inputMode="numeric" value={draft.orderCode ?? ''} onChange={(event) => changeDraft('orderCode', event.target.value.replace(/\D/g, '').slice(0, 5))} placeholder="5 dígitos" maxLength={5} /></label>
              <label className="finance-field finance-field--xs"><span>Nº do recebimento</span><input inputMode="numeric" value={draft.paycode ?? ''} onChange={(event) => changeDraft('paycode', event.target.value.replace(/\D/g, '').slice(0, 4))} placeholder="4 dígitos" maxLength={4} /></label>
              <label className="finance-field finance-field--sm"><span>Nº da OS</span><input value={draft.workOrderNumber ?? ''} onChange={(event) => changeDraft('workOrderNumber', event.target.value)} maxLength={40} /></label>
              <label className="finance-field finance-field--sm"><span>Situação</span><span className="finance-native-select"><select value={draft.settlement} onChange={(event) => {
                const value = event.target.value;
                changeDraft('settlement', value === 'PENDING' || value === 'PARTIAL' || value === 'PAID' ? value : 'ALL');
              }}><option value="ALL">Todas</option><option value="PENDING">Pendente</option><option value="PARTIAL">Parcial</option><option value="PAID">Baixada</option></select><ChevronDown size={15} /></span></label>
            </div>
            <div className="finance-filters__row">
              <label className="finance-field finance-field--md"><span>Vencimento</span><span className="finance-native-select"><select value={draft.overdue} onChange={(event) => changeDraft('overdue', event.target.value === 'ONLY' || event.target.value === 'EXCLUDE' ? event.target.value : 'ALL')}><option value="ALL">Todos</option><option value="ONLY">Somente vencidos</option><option value="EXCLUDE">Não vencidos</option></select><ChevronDown size={15} /></span></label>
              <label className="finance-field finance-field--lg"><span>Forma de pagamento</span><span className="finance-native-select"><select value={draft.paymentMethod ?? ''} onChange={(event) => changeDraft('paymentMethod', methodOptions.find((item) => item.value === event.target.value)?.value)}><option value="">Todas</option>{methodOptions.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}</select><ChevronDown size={15} /></span></label>
              <label className="finance-field finance-field--md"><span>Período por</span><span className="finance-native-select"><select value={draft.dateBasis} onChange={(event) => changeDraft('dateBasis', event.target.value === 'DUE' || event.target.value === 'RECEIPT' ? event.target.value : 'POSTED')}><option value="POSTED">Data de lançamento</option><option value="DUE">Vencimento</option><option value="RECEIPT">Data da baixa</option></select><ChevronDown size={15} /></span></label>
              <label className="finance-field finance-field--date"><span>Data inicial</span><input type="date" value={draft.dateFrom ?? ''} onChange={(event) => changeDraft('dateFrom', event.target.value)} /></label>
              <label className="finance-field finance-field--date"><span>Data final</span><input type="date" value={draft.dateTo ?? ''} onChange={(event) => changeDraft('dateTo', event.target.value)} /></label>
            </div>
            <div className="finance-filters__actions"><button type="button" className="finance-clear-button" onClick={clearFilters}><RotateCcw size={14} /> Limpar</button><button type="submit" className="button button--primary"><Search size={15} /> Aplicar filtros</button></div>
          </div>
          {filterError && <p className="finance-filters__error" role="alert">{filterError}</p>}
        </form></div></FilterPanel>

        {list.isPending ? <div className="finance-loading" role="status" aria-label="Carregando lançamentos"><div /><div /><div /><div /></div>
         : list.isError ? <div className="finance-empty" role="alert"><AlertCircle size={30} /><h3>Não foi possível carregar os lançamentos</h3><button type="button" className="button button--secondary" onClick={() => void list.refetch()}>Tentar novamente</button></div>
         : !allGroups.length ? <div className="finance-empty"><span className="finance-empty__icon"><ArrowDownLeft size={27} /></span><h3>{activeFilterCount ? 'Nenhum lançamento encontrado' : 'Nenhum lançamento registrado'}</h3>
            {activeFilterCount > 0 ? <button type="button" className="button button--secondary" onClick={clearFilters}>Limpar filtros</button>
              : access.can('sales.access') && <Link to="/portal-de-servicos" className="button button--secondary">Ir para o Portal de Serviços <ArrowRight size={15} /></Link>}
          </div> : <>
          <div className="finance-table-scroll"><table className="finance-table">
            <thead><tr><th>Lançamento</th><th>Tipo</th><th>Forma</th><th>Valor</th><th>Baixado</th><th>Em aberto</th><th>Vencimento</th><th>Situação</th><th className="finance-table__actions-head">Ações</th></tr></thead>
            {allGroups.map((group) => <tbody key={group.kind + group.groupId} className="finance-table__group">
              {rows(group).map((row) => {
                const payment = row.payment;
                const label = paymentLabel(row);
                const identifier = row.kind === 'SALE' ? '#' + row.group.orderCode : 'Lançamento manual';
                return <tr key={payment.installmentId} className={'finance-table__payment' + (payment.matchesFilter ? '' : ' finance-table__context')} onClick={() => open(row)}>
                  <td><span className="finance-payment-sale" title={identifier + ' · ' + row.group.customerName}><b>{identifier}</b><span>{row.group.customerName}</span></span>
                    <button type="button" className="finance-payment-link" onClick={(event) => { event.stopPropagation(); open(row); }}>{label}</button>
                    <small>{row.kind === 'SALE' ? 'Código do pagamento ' + row.payment.paycode + (row.group.workOrderNumber ? ' · OS ' + row.group.workOrderNumber : '') : 'Pedido — · Código do pagamento —'}
                      {!payment.matchesFilter && <em> · Fora do filtro</em>}</small>
                  </td>
                  <td><EntryType type={group.type} /></td>
                  <td>{row.kind === 'SALE' ? methodName(row.payment.paymentMethod) : '—'}</td>
                  <td className="finance-money">{currency(payment.originalAmount)}</td>
                  <td className="finance-money finance-money--paid">{currency(payment.paidAmount)}</td>
                  <td className="finance-money finance-money--open">{currency(payment.remainingAmount)}</td>
                  <td><DueCell payment={payment} today={today} /></td>
                  <td><PaymentStatus row={row} /></td>
                  <td><div className="finance-row-actions">
                    {canSettle(row) && <button type="button" className="finance-receive-button" aria-label={'Baixar ' + label + ' de ' + group.customerName}
                      onClick={(event) => { event.stopPropagation(); settle(row); }}><ArrowDownToLine size={14} aria-hidden="true" /> Baixar</button>}
                    <button type="button" className="finance-row-open" aria-label={'Abrir ' + label + ' de ' + group.customerName}
                      onClick={(event) => { event.stopPropagation(); open(row); }}><ArrowRight size={17} /></button>
                  </div></td>
                </tr>;
              })}
            </tbody>)}
          </table></div>
          <div className="finance-mobile-list">{allGroups.map((group) => <section key={group.kind + group.groupId} className="finance-mobile-group">
            <div className="finance-mobile-group__head"><span>{group.kind === 'SALE' ? '#' + group.orderCode : 'Lançamento manual'}</span>
              <strong>{group.customerName}</strong><small>{shortDate(group.postedOn)}{group.kind === 'SALE' && group.workOrderNumber ? ' · OS ' + group.workOrderNumber : ''}</small></div>
            {rows(group).map((row) => <article key={row.payment.installmentId} className={'finance-mobile-payment' + (row.payment.matchesFilter ? '' : ' is-context')}>
              <span><button type="button" className="finance-payment-link" onClick={() => open(row)}>{paymentLabel(row)}</button>
                <EntryType type={group.type} /><PaymentStatus row={row} /></span>
              <small>{row.kind === 'SALE' ? 'Código do pagamento ' + row.payment.paycode + ' · ' + methodName(row.payment.paymentMethod) : 'Pedido — · Código do pagamento — · Forma —'}
                {row.payment.matchesFilter ? '' : ' · Fora do filtro'}</small>
              <span><b>{currency(row.payment.originalAmount)}</b><b className="finance-mobile-payment__open">{currency(row.payment.remainingAmount)} em aberto</b></span>
              <span><small>{row.payment.dueOn ? 'Vencimento ' + shortDate(row.payment.dueOn) : 'Sem vencimento'}</small>
                {canSettle(row) && <button type="button" className="finance-receive-button" onClick={() => settle(row)}><ArrowDownToLine size={14} aria-hidden="true" /> Baixar</button>}</span>
            </article>)}
          </section>)}</div>
          <footer className="finance-ledger__footer"><span>Página {pageIndex + 1} · {allGroups.length} {allGroups.length === 1 ? 'grupo' : 'grupos'} nesta página</span>
            <div><button type="button" aria-label="Página anterior" disabled={pageIndex === 0} onClick={() => setPageIndex((value) => value - 1)}><ChevronLeft size={16} /></button>
              <span>{pageIndex + 1}</span><button type="button" aria-label="Próxima página" disabled={!list.data?.nextCursor} onClick={nextPage}><ChevronRight size={16} /></button></div>
          </footer>
        </>}
      </section>
    </main>
    {creating && <FinanceManualEntryDialog companies={eligible} activeCompanyId={companyId} onClose={closeCreation} onCreated={created} />}
    {receiving && <FinanceReceiptDialog key={receiving.payment.installmentId} companyId={companyId} sale={receiving.sale} payment={receiving.payment}
      onClose={() => setReceiving(null)} onDone={(message) => { setReceiving(null); saleChanged(message); }} />}
    {selected?.kind === 'SALE' && <FinancePaymentModal companyId={companyId} saleId={selected.saleId} installmentId={selected.installmentId}
      onClose={() => setSelected(null)} onChanged={saleChanged} />}
    {selected?.kind === 'MANUAL' && <FinanceManualInstallmentDialog key={companyId + selected.installmentId} companyId={companyId}
      installmentId={selected.installmentId} initialAction={selected.action} canSettle={access.can('finance.manual_settle')} canReverse={access.can('finance.manual_reverse')}
      onClose={() => setSelected(null)} onChanged={(message) => { refreshLedger(companyId); setToast({ message }); }} />}
    {toast && <div className="action-toast finance-ledger-toast">
      <div className="action-toast__body" role="status"><strong>Financeiro</strong><span>{toast.message}</span></div>
      {toast.installmentId && <button type="button" className="button button--secondary" onClick={() => {
        if (toast.installmentId) setSelected({ kind: 'MANUAL', installmentId: toast.installmentId });
      }}>Ver lançamento</button>}
      <button type="button" className="icon-button" aria-label="Fechar confirmação" onClick={() => setToast(null)}><X size={16} /></button>
    </div>}
  </WorkspaceLayout>;
}
