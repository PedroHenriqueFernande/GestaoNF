import { isFinanceOverviewFor } from '../finance/finance-query-keys';
import { useReadOnlyCompanyIds } from '../billing/useReadOnlyCompanyIds';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useLocation, useSearchParams } from 'react-router';
import { AlertCircle, ChevronLeft, ChevronRight, FilePlus2, Plus, RefreshCw, Search } from 'lucide-react';
import { closure } from '@gestaonf/permissions';
import { api, ApiError, type Company, type Sale, type SaleDetail, type SaleStatus, type User } from '../../api/client';
import { CompanyLogo } from '../../components/CompanyLogo';
import { CompanyFilter } from '../../components/CompanyFilter';
import { possibleCreationCompanies, useCompanyFilter, type CompanySelection } from '../../components/company-filter';
import { countAppliedFilters, FilterButton, FilterPanel, useFilterPanel } from '../../components/FilterPanel';
import { WorkspaceLayout } from '../../components/WorkspaceLayout';
import { ActionToast } from '../../components/ActionToast';
import { creationShortcutTarget, permissionView, salesReviewTarget, companiesWithPermissions, quickActionCompanies } from '../permissions/usePermissions';
import { NfseRowAction } from '../fiscal/NfseRowAction';
import { nfsePermissions } from '../fiscal/nfse-helpers';
import { SaleActionsMenu } from './SaleActionsMenu';
import { SaleDeleteDialog } from './SaleDeleteDialog';
import { SaleDiscardDialog } from './SaleDiscardDialog';
import { saleActions } from './sale-permissions';
import { SaleDetailPanel } from './SaleDetailPanel';
import { SaleEditor } from './SaleEditor';
import './sales.css';

const PAGE_SIZE = 20;
const currency = (value: string) => new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' }).format(Number(value));
const date = (value: string | null) => value ? new Intl.DateTimeFormat('pt-BR', { timeZone: 'UTC' }).format(new Date(`${value}T12:00:00Z`)) : 'A definir';
const statusLabel = (value: SaleStatus) => value === 'CONFIRMED' ? 'Confirmado' : value === 'DRAFT' ? 'Rascunho' : 'Excluída';
type EditorSession = { key: number; companyId: string; saleId: string | null; draft: SaleDetail | null; choices: Company[] };

/** Identifica a empresa do pedido na visão consolidada: foto ou iniciais (decorativas) + nome para leitor de tela. */
function SaleCompany({ company }: { company: Company | undefined }) {
  const name = company?.tradeName ?? 'Empresa';
  return <span className="sales-company" title={name}><CompanyLogo company={company} className="sales-company__logo" /><span className="sales-company__name">{name}</span></span>;
}

export function SalesPage({ user }: { user: User }) {
  const queryClient = useQueryClient();
  const [params, setParams] = useSearchParams();
  const location = useLocation();
  const latestParams = useRef(params);
  const latestLocation = useRef(location);
  const closedEditLocation = useRef<string | null>(null);
  useLayoutEffect(() => {
    if (location.search !== window.location.search) return;
    latestParams.current = params;
    latestLocation.current = location;
  }, [params, location]);
  const companies = useQuery({ queryKey: ['companies'], queryFn: api.companies });
  const readOnly = useReadOnlyCompanyIds();
  const eligible = companies.data && companiesWithPermissions(companies.data, ['sales.access']);
  const companyFilter = useCompanyFilter(user.id, 'sales', eligible, 'consolidated');
  const { scope } = companyFilter;
  const scopeKey = scope.kind === 'none' ? 'none' : scope.key;
  const companyId = scope.kind === 'single' ? scope.companyId : '';
  const multiple = scope.kind === 'all';
  const [draftCompany, setDraftCompany] = useState<CompanySelection>();
  const filterPanel = useFilterPanel();
  const [searchInput, setSearchInput] = useState('');
  const [search, setSearch] = useState('');
  const [status, setStatus] = useState<SaleStatus | 'ALL'>('ALL');
  const [page, setPage] = useState(0);
  const [editor, setEditor] = useState<EditorSession | null>(null);
  const editorSequence = useRef(0);
  const [openingId, setOpeningId] = useState<string | null>(null);
  const [selected, setSelected] = useState<{ id: string; companyId: string } | null>(null);
  const [toast, setToast] = useState('');
  const [shortcutError, setShortcutError] = useState('');
  const [deleting, setDeleting] = useState<{ sale: Sale; trigger: HTMLButtonElement | null } | null>(null);
  const [discarding, setDiscarding] = useState<{ sale: Sale; trigger: HTMLButtonElement | null } | null>(null);
  const [dismissedReview, setDismissedReview] = useState<string | null>(null);
  const review = dismissedReview === location.key ? null : salesReviewTarget(params, companies.data, companyId || undefined);
  const reviewId = review?.id, reviewCompanyId = review?.companyId;
  const accessFor = (id: string) => permissionView(companies.data, id);
  const creationOptions = possibleCreationCompanies(companies.data ?? [], scope, [...closure(['sales.create'])]);
  const canCreate = creationOptions.length > 0;
  const canViewSales = scope.kind !== 'none';
  const [resolvedScopeKey, setResolvedScopeKey] = useState(scopeKey);
  if (resolvedScopeKey !== scopeKey) { setResolvedScopeKey(scopeKey); setPage(0); }
  useEffect(() => {
    // O BrowserRouter pode renderizar a localização anterior enquanto conclui um replace.
    if (location.search !== window.location.search || closedEditLocation.current === location.key) return;
    if (!params.has('editar') || !companies.data) return;
    if (editor && editor.saleId === reviewId && editor.companyId === reviewCompanyId) return;
    if (!reviewId || !reviewCompanyId) { setToast('Pedido ou empresa inválidos.'); setEditParams(null); return; }
    const sequence = editorSequence.current;
    let active = true;
    void api.sale(reviewCompanyId, reviewId).then(detail => {
      if (!active || sequence !== editorSequence.current) return;
      if (detail.id !== reviewId || detail.companyId !== reviewCompanyId) throw new Error('Recurso indisponível.');
      const { edit } = saleActions(detail, accessFor(reviewCompanyId), user.id);
      if (edit) openEditor(detail); else openDetail(detail.id, reviewCompanyId);
      if (!edit || detail.status !== 'DRAFT') setEditParams(null);
    }).catch((cause) => {
      if (!active || sequence !== editorSequence.current) return;
      if (cause instanceof ApiError && cause.code === 'SALE_DRAFT_DISCARDED') changed('Este rascunho foi descartado.', reviewCompanyId, true);
      else setToast('Não foi possível abrir o pedido. Tente novamente.');
      setEditParams(null);
    });
    return () => { active = false; };
  }, [params, setParams, location.key, location.search, companies.data, reviewId, reviewCompanyId, editor]);
  useEffect(() => {
    if (params.get('novo') !== '1' || !companies.data) return;
    const shortcut = creationShortcutTarget(params, companies.data, 'sales');
    if (shortcut.kind === 'unavailable') setShortcutError('Empresa do atalho indisponível. Nenhum cadastro foi aberto.');
    else if (!editor && (shortcut.kind === 'company' || canCreate)) openEditor(null, shortcut.kind === 'company' ? shortcut.companyId : undefined);
    const next = new URLSearchParams(latestParams.current);
    next.delete('novo');
    if (shortcut.kind !== 'none') { next.delete('origem'); next.delete('empresa'); }
    replaceParams(next);
  }, [params, setParams, companyId, companies.data, canCreate, editor]);
  useEffect(() => {
    // Clique em "Portal de Serviços" no menu lateral volta para a lista, como o botão de voltar do editor.
    if ((location.state as { workspaceNav?: boolean } | null)?.workspaceNav !== true) return;
    closeEditor(); setSelected(null);
  }, [location.key, location.state]);
  useEffect(() => { if (!toast) return; const timer = setTimeout(() => setToast(''), 5000); return () => clearTimeout(timer); }, [toast]);
  const list = useQuery({
    queryKey: ['sales', user.id, scopeKey, status, search, page],
    // A lista por empresa não tem total somado: `summary: null` mantém um único formato de dados para a tela.
    queryFn: async () => multiple ? api.salesOverview({ companies: 'all' }, { status, search, page, limit: PAGE_SIZE }) : { ...await api.sales(companyId, { status, search, page, limit: PAGE_SIZE }), summary: null },
    enabled: canViewSales,
  });
  const companyById = useMemo(() => new Map((companies.data ?? []).map((company) => [company.id, company])), [companies.data]);
  const logout = useMutation({ mutationFn: api.logout, onSuccess: () => { queryClient.clear(); window.location.assign('/portal-de-servicos'); } });
  useEffect(() => { if (!list.isFetching && list.error instanceof ApiError && list.error.status === 403) companyFilter.revokeSelection(list.error); }, [list.error, list.isFetching, companyFilter.revokeSelection]);
  const maxPage = Math.max(0, Math.ceil((list.data?.total ?? 0) / PAGE_SIZE) - 1);

  function openEditor(draft: SaleDetail | null, creationCompanyId?: string) {
    const choices = draft ? (companies.data ?? []).filter(c => c.id === draft.companyId)
      : creationCompanyId ? quickActionCompanies(companies.data ?? [], 'sales', 'sales.create') : creationOptions;
    const target = draft?.companyId ?? creationCompanyId ?? (choices.length === 1 ? choices[0].id : '');
    setEditor({ key: ++editorSequence.current, companyId: target, saleId: draft?.id ?? null, draft, choices });
    setSelected(null);
    if (!draft) window.scrollTo(0, 0);
    if (draft?.status === 'DRAFT') setEditParams(draft);
  }
  function closeEditor() {
    editorSequence.current += 1;
    setEditor(null);
    setEditParams(null);
  }
  function openDetail(id: string, saleCompanyId: string) { setSelected({ id, companyId: saleCompanyId }); }
  function changeEditorCompany(next: string) {
    if (!editor?.choices.some(c => c.id === next) || !quickActionCompanies(companies.data ?? [], 'sales', 'sales.create').some(c => c.id === next)) return;
    const key = ++editorSequence.current;
    setEditor(current => current && { ...current, key, companyId: next });
  }
  function searchSales(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); setPage(0); setSearch(searchInput.trim());
    if (draftCompany !== undefined) { companyFilter.setSelection(draftCompany); setDraftCompany(undefined); }
  }
  function clearFilters() {
    companyFilter.setSelection('ALL'); setDraftCompany(undefined); setPage(0); setStatus('ALL'); setSearch(''); setSearchInput('');
  }
  function changed(message: string, saleCompanyId: string, affectsCrm = false) {
    setToast(message);
    void queryClient.invalidateQueries({ queryKey: ['sales'] }); // lista por empresa e consolidada
    for (const key of ['sale', 'finance-receivables', 'finance-summary', 'finance-detail', 'finance-ledger', 'finance-ledger-summary']) void queryClient.invalidateQueries({ queryKey: [key, saleCompanyId] });
    void queryClient.invalidateQueries({ predicate: query => isFinanceOverviewFor(query.queryKey, user.id, saleCompanyId) });
    if (!affectsCrm) return;
    for (const key of ['proposal', 'proposal-history', 'proposals', 'crm-opportunities', 'crm-opportunity', 'crm-status-count', 'crm-history']) {
      void queryClient.invalidateQueries({ queryKey: [key, saleCompanyId] });
    }
    void queryClient.invalidateQueries({ queryKey: ['crm', 'overview'] });
  }
  function replaceParams(next: URLSearchParams) {
    if (next.toString() === latestParams.current.toString()) return;
    latestParams.current = next;
    setParams(next, { replace: true });
  }
  function setEditParams(sale: { id: string; companyId: string } | null) {
    const next = new URLSearchParams(latestParams.current);
    if (sale) { next.set('editar', sale.id); next.set('empresa', sale.companyId); }
    else {
      // O Router pode publicar a nova URL depois de o editor já ter desmontado.
      if (new URLSearchParams(latestLocation.current.search).has('editar')) {
        closedEditLocation.current = latestLocation.current.key;
        setDismissedReview(latestLocation.current.key);
      }
      next.delete('editar'); next.delete('empresa');
    }
    replaceParams(next);
  }
  function draftSaved(sale: SaleDetail) {
    if (editor?.key !== editorSequence.current || sale.companyId !== editor.companyId) return;
    if (editor.saleId !== sale.id) {
      setEditor({ ...editor, saleId: sale.id });
      setEditParams(sale);
    }
    void queryClient.invalidateQueries({ queryKey: ['sales'] });
  }
  async function reloadDraft(saleId: string) {
    if (!editor) return;
    try {
      const sale = await api.sale(editor.companyId, saleId);
      if (editor.key !== editorSequence.current) return;
      if (sale.status !== 'DRAFT') { lockedElsewhere(sale); return; }
      openEditor(sale);
    } catch (cause) {
      if (editor.key !== editorSequence.current) return;
      if (cause instanceof ApiError && cause.status === 404) gone();
      else setToast('Não foi possível recarregar o pedido. Tente novamente.');
    }
  }
  function lockedElsewhere(sale: SaleDetail) {
    if (editor?.key !== editorSequence.current) return;
    closeEditor();
    queryClient.setQueryData(['sale', sale.companyId, sale.id], sale);
    openDetail(sale.id, sale.companyId);
    changed(`Pedido #${sale.orderCode} ${sale.status === 'CANCELED' ? 'já foi excluído' : 'já foi confirmado'}.`, sale.companyId, true);
  }
  function gone() {
    if (editor?.key !== editorSequence.current) return;
    closeEditor();
    changed('Este rascunho foi descartado.', editor.companyId, true);
  }
  function discarded(sale: { orderCode: string; companyId: string }) {
    if (editor?.key !== editorSequence.current) return;
    closeEditor();
    changed(`Rascunho #${sale.orderCode} descartado.`, sale.companyId, true);
  }
  function created(sale: SaleDetail) {
    if (editor?.key !== editorSequence.current) return;
    const existing = editor.draft;
    const confirmedEdit = existing?.status === 'CONFIRMED';
    closeEditor();
    queryClient.setQueryData(['sale', sale.companyId, sale.id], sale);
    changed(`Pedido #${sale.orderCode} ${confirmedEdit ? 'atualizado' : 'confirmado'} com sucesso.`, sale.companyId, !confirmedEdit);
    if (!existing) openDetail(sale.id, sale.companyId);
    setPage(0); setStatus('ALL'); setSearch(''); setSearchInput('');
  }
  function resume(draft: SaleDetail) { openEditor(draft); }
  async function openSale(sale: Sale) {
    if (openingId) return;
    if (!saleActions(sale, accessFor(sale.companyId), user.id).edit) { openDetail(sale.id, sale.companyId); return; }
    const sequence = editorSequence.current;
    setOpeningId(sale.id);
    try {
      const detail = await api.sale(sale.companyId, sale.id);
      if (sequence !== editorSequence.current) return;
      if (saleActions(detail, accessFor(detail.companyId), user.id).edit) openEditor(detail);
      else openDetail(detail.id, detail.companyId);
    } catch {
      if (sequence === editorSequence.current) setToast('Não foi possível abrir o pedido. Tente novamente.');
    }
    finally { setOpeningId(null); }
  }

  function renderRowActions(sale: Sale) {
    const access = accessFor(sale.companyId);
    return <div className="sales-row-actions">
      <NfseRowAction sale={sale} access={access} onNotice={setToast} />
      <SaleActionsMenu
        orderCode={sale.orderCode}
        companyId={sale.companyId}
        actions={saleActions(sale, access, user.id)}
        nfse={{ saleId: sale.id, confirmed: sale.status === 'CONFIRMED', permissions: nfsePermissions(access), onNotice: setToast }}
        onEdit={() => void openSale(sale)}
        onDelete={(trigger) => setDeleting({ sale, trigger })}
        onDiscard={(trigger) => setDiscarding({ sale, trigger })}
      />
    </div>;
  }

  return <WorkspaceLayout user={user} companies={companies.data} operationCompanyId={editor?.companyId || selected?.companyId || deleting?.sale.companyId || discarding?.sale.companyId} supportCompanyId={scope.kind === 'single' ? scope.companyId : undefined} onLogout={() => logout.mutate()} loggingOut={logout.isPending} className="sales-workspace">
    {companyFilter.announcement && <p role="status">{companyFilter.announcement}</p>}
    {shortcutError && <p className="notice notice--error" role="alert">{shortcutError}</p>}
    {editor && companies.data ? <SaleEditor key={editor.key} companyId={editor.companyId} companies={editor.choices}
      draft={editor.draft} userId={user.id} onCompanyChange={changeEditorCompany} onClose={closeEditor} onCreated={created}
      onDraftSaved={draftSaved} onReload={(saleId) => void reloadDraft(saleId)} onLocked={lockedElsewhere} onGone={gone} onDiscarded={discarded} /> : <main id="workspace-main" className="sales-main" tabIndex={-1}>
      <h1 className="sr-only">Portal de Serviços</h1>
      {companies.isError && <div className="sales-error" role="alert">Não foi possível carregar suas empresas. <button onClick={() => companies.refetch()}>Tentar novamente</button></div>}
      <section className="sales-ledger" aria-labelledby="sales-ledger-title"><div className="sales-ledger__header"><div><span className="sales-ledger__line" /><h2 id="sales-ledger-title" tabIndex={-1}>Lançamentos</h2><span className="sales-ledger__count">{list.data?.total ?? '-'} pedidos</span><FilterButton control={filterPanel} count={countAppliedFilters({ search, status }) + (companyFilter.filterSelection === 'ALL' ? 0 : 1)} /></div><div className="sales-ledger__actions">{canCreate && <button type="button" className="button button--primary sales-create-button" onClick={() => openEditor(null)} disabled={!multiple && !companyId}><Plus size={17} /> Nova venda de serviço</button>}<button type="button" className="sales-ledger__refresh" onClick={() => list.refetch()} aria-label="Atualizar vendas" title="Atualizar vendas" disabled={list.isFetching || scope.kind === 'none'}><RefreshCw size={16} /></button></div></div>
        <FilterPanel control={filterPanel}>
          <div className="sales-toolbar"><div className="sales-tabs" role="group" aria-label="Filtrar pedidos por situação">{([['ALL', 'Todos'], ['CONFIRMED', 'Confirmados'], ['DRAFT', 'Rascunhos'], ['CANCELED', 'Excluídas']] as const).map(([value, label]) => <button key={value} type="button" aria-pressed={status === value} className={status === value ? 'is-selected' : ''} onClick={() => { setStatus(value); setPage(0); }}>{label}</button>)}</div><form onSubmit={searchSales} className="sales-filters"><CompanyFilter className="field" companies={eligible ?? []} value={draftCompany ?? companyFilter.filterSelection} onChange={setDraftCompany} /><label className="field">Pesquisar pedidos<input aria-label="Pesquisar pedidos" placeholder="Pedido, OS ou cliente" value={searchInput} onChange={(event) => setSearchInput(event.target.value)} /></label><button type="button" className="button button--secondary" onClick={clearFilters}>Limpar filtros</button><button type="submit" className="button button--primary"><Search size={17} /> Aplicar filtros</button></form></div>
        </FilterPanel>
        {companyFilter.revalidationBlocked ? <div role="alert">Não foi possível validar o acesso das empresas. <button type="button" onClick={companyFilter.retryScope}>Tentar novamente</button></div> : list.isPending ? <div className="sales-loading"><div /><div /><div /><div /></div> : list.isError ? <div className="sales-list-error"><AlertCircle size={24} /><strong>Não foi possível carregar as vendas.</strong><button type="button" onClick={() => list.refetch()}>Tentar novamente</button></div> : list.data.items.length === 0 ? <div className="sales-empty"><FilePlus2 size={34} /><strong>{search || status !== 'ALL' ? 'Nenhum pedido encontrado' : 'Seu portal começa aqui'}</strong><p>{search || status !== 'ALL' ? 'Altere a pesquisa ou os filtros para ver outros pedidos.' : 'Registre sua primeira venda de serviço. Os lançamentos aparecerão aqui automaticamente.'}</p>{!search && status === 'ALL' && canCreate && <button type="button" className="button button--primary" onClick={() => openEditor(null)}>Nova venda de serviço</button>}</div> : <>
          <div className="sales-table-scroll"><table className="sales-table"><thead><tr>{multiple && <th className="sales-company-head">Empresa</th>}<th>Cliente</th><th>Usuário</th><th>OS</th><th>Data</th><th>Valor</th><th>Situação</th><th className="sales-actions-head">Ações</th></tr></thead><tbody>{list.data.items.map((sale) => <tr key={sale.id} className={readOnly.has(sale.companyId) ? 'is-readonly' : undefined} onClick={() => void openSale(sale)} aria-busy={openingId === sale.id}>{multiple && <td className="sales-company-cell"><SaleCompany company={companyById.get(sale.companyId)} /></td>}<td className="sales-customer"><button type="button" className="sales-customer__open" title={sale.customerNameSnapshot} aria-label={multiple ? `Abrir pedido ${sale.orderCode} de ${companyById.get(sale.companyId)?.tradeName ?? 'Empresa'}` : `Abrir pedido ${sale.orderCode}`} onClick={(event) => { event.stopPropagation(); void openSale(sale); }}><strong className="sales-cell-label">{sale.customerNameSnapshot}</strong></button><small>{sale.customerKindSnapshot === 'PJ' ? 'Pessoa jurídica' : sale.customerKindSnapshot === 'PF' ? 'Pessoa física' : 'Tipo não identificado'}</small></td><td className="sales-creator" title={sale.createdByUserName}><span className="sales-cell-label">{sale.createdByUserName}</span></td><td className="sales-os" title={sale.workOrderNumber ?? undefined}>{sale.workOrderNumber ? <span className="sales-cell-label">{sale.workOrderNumber}</span> : <span className="sales-os__empty">-</span>}</td><td>{date(sale.soldOn)}</td><td className="sales-value">{currency(sale.totalAmount)}</td><td><span className={`sale-status sale-status--${sale.status.toLowerCase()}`}>{statusLabel(sale.status)}</span></td><td className="sales-actions-cell">{renderRowActions(sale)}</td></tr>)}</tbody></table></div>
          <div className="sales-mobile-list">{list.data.items.map((sale) => <div key={sale.id} className={`sales-mobile-card-wrap${readOnly.has(sale.companyId) ? ' is-readonly' : ''}`}><button type="button" className="sales-mobile-card" onClick={() => void openSale(sale)} disabled={openingId === sale.id}><div><strong>#{sale.orderCode}</strong>{multiple && <SaleCompany company={companyById.get(sale.companyId)} />}<span className={`sale-status sale-status--${sale.status.toLowerCase()}`}>{statusLabel(sale.status)}</span></div><h3>{sale.customerNameSnapshot}</h3>{multiple && <small className="sales-mobile-card__company">{companyById.get(sale.companyId)?.tradeName ?? 'Empresa'}</small>}<p>{date(sale.soldOn)}{sale.workOrderNumber ? ` · OS ${sale.workOrderNumber}` : ''}</p><p className="sales-mobile-card__creator">Lançado por {sale.createdByUserName}</p><strong className="sales-mobile-card__value">{currency(sale.totalAmount)}</strong></button>{renderRowActions(sale)}</div>)}</div>
          <footer className="sales-ledger__footer"><span>Exibindo {page * PAGE_SIZE + 1}–{Math.min((page + 1) * PAGE_SIZE, list.data.total)} de {list.data.total}</span><div><button type="button" aria-label="Página anterior" disabled={page === 0} onClick={() => setPage((value) => value - 1)}><ChevronLeft size={17} /></button><span>Página {page + 1} de {maxPage + 1}</span><button type="button" aria-label="Próxima página" disabled={page >= maxPage} onClick={() => setPage((value) => value + 1)}><ChevronRight size={17} /></button></div></footer>
        </>}
      </section>
    </main>}
    {selected && <SaleDetailPanel userId={user.id} companyId={selected.companyId} saleId={selected.id} onClose={() => setSelected(null)}
      onChanged={(message) => changed(message, selected.companyId)} onRemoved={(message) => changed(message, selected.companyId, true)} onEdit={resume} />}
    {deleting && <SaleDeleteDialog companyId={deleting.sale.companyId} sale={deleting.sale} onClose={() => { deleting.trigger?.focus(); setDeleting(null); }} onDeleted={(detail) => { setDeleting(null); document.getElementById('sales-ledger-title')?.focus(); changed(`Pedido #${detail.orderCode} excluído.`, detail.companyId, true); }} />}
    {discarding && <SaleDiscardDialog companyId={discarding.sale.companyId} sale={discarding.sale}
      onClose={() => { discarding.trigger?.focus(); setDiscarding(null); }}
      onDiscarded={() => { setDiscarding(null); document.getElementById('sales-ledger-title')?.focus(); changed(`Rascunho #${discarding.sale.orderCode} descartado.`, discarding.sale.companyId, true); }} />}
    {/* Região viva sempre montada: só o conteúdo muda, para o leitor de tela anunciar. */}
    <ActionToast notice={toast ? { title: 'Portal de Serviços', message: toast, duration: 5000 } : null} />
  </WorkspaceLayout>;
}
