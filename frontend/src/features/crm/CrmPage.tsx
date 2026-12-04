import { useEffect, useMemo, useState } from 'react';
import type { FormEvent } from 'react';
import { useMutation, useQueries, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useLocation, useSearchParams } from 'react-router';
import { AlertCircle, ArrowRight, BriefcaseBusiness, CalendarDays, ChevronDown, ChevronLeft, ChevronRight, Columns3, List, Plus, RefreshCw, RotateCcw, Search, UsersRound } from 'lucide-react';
import { api, type CrmCreateResult, type CrmFilters, type CrmOpportunity, type CrmStatus, type User } from '../../api/client';
import { isOverviewForbidden, useCompanyScope, useOverviewFallback } from '../../components/company-scope';
import { countAppliedFilters, FilterButton, FilterPanel, useFilterPanel } from '../../components/FilterPanel';
import { WorkspaceLayout } from '../../components/WorkspaceLayout';
import { creationOptions } from './CompanyField';
import { CrmKanban, KANBAN_PAGE_SIZE } from './CrmKanban';
import { CrmLeadModal } from './CrmLeadModal';
import { CrmOpportunityModal } from './CrmOpportunityModal';
import { STATUS_REORDER_SHORTCUTS, useCrmStatusOrder } from './useCrmStatusOrder';
import { crmFormTarget, permissionView } from '../permissions/usePermissions';
import { CRM_STATUSES, money, originLabel, shortDateTime, statusLabel } from './crm-utils';
import './crm.css';
import './crm-kanban.css';

const PAGE_SIZE = 20;
const BOARD_REFRESH_MS = 60_000;
const emptyFilters = (): CrmFilters => ({ periodBy: 'ENTRY_RECEIVED' });

export function CrmPage({ user }: { user: User }) {
  const queryClient = useQueryClient();
  const statusOrder = useCrmStatusOrder(user.id);
  const [params, setParams] = useSearchParams();
  const location = useLocation();
  const [dismissedLink, setDismissedLink] = useState<string | null>(null);
  const companies = useQuery({ queryKey: ['companies'], queryFn: api.companies });
  const formLink = dismissedLink === location.key ? null : crmFormTarget(params, companies.data);
  const linkKey = formLink ? `${formLink.formId}:${formLink.companyId ?? ''}` : null;
  const [currentLink, setCurrentLink] = useState(linkKey);
  const [storedCompany, setStoredCompany] = useState(() => sessionStorage.getItem('gestaonf.companyId') ?? '');
  const [draft, setDraft] = useState<CrmFilters>(() => ({ ...emptyFilters(), formId: formLink?.formId }));
  const [applied, setApplied] = useState<CrmFilters>(() => ({ ...emptyFilters(), formId: formLink?.formId }));
  const [page, setPage] = useState(0);
  const [view, setView] = useState<'board' | 'list'>('board');
  const [boardPages, setBoardPages] = useState<Partial<Record<CrmStatus, number>>>({});
  const [creating, setCreating] = useState(false);
  const [createCompanyId, setCreateCompanyId] = useState('');
  const [selected, setSelected] = useState<CrmOpportunity | null>(null);
  const [toast, setToast] = useState('');
  const [filterError, setFilterError] = useState('');
  const filterPanel = useFilterPanel();
  const scope = useCompanyScope(user, companies.data, 'crm', 'crm.access');
  const multiple = formLink?.companyId ? null : scope.multiple;
  const baseCompanyId = companies.data?.some(({ id }) => id === storedCompany) ? storedCompany : companies.data?.[0]?.id ?? '';
  const companyId = formLink?.companyId ?? (
    multiple && !permissionView(companies.data, baseCompanyId).can('crm.access') ? multiple.ids[0] : baseCompanyId
  );
  const access = permissionView(companies.data, companyId);
  const companyById = useMemo(() => new Map((companies.data ?? []).map(company => [company.id, company])), [companies.data]);
  const leadOptions = multiple ? creationOptions(companies.data, multiple.ids, id => permissionView(companies.data, id).can('crm.create')) : null;
  const leadCompanyId = leadOptions ? leadOptions.find(company => company.id === createCompanyId)?.id ?? (leadOptions.length === 1 ? leadOptions[0].id : '') : companyId;
  const canCreate = leadOptions ? leadOptions.length > 0 : access.can('crm.create');
  const canList = !!multiple || (!!companyId && access.can('crm.access'));

  // Sincroniza a URL antes que as consultas renderizem com um filtro da empresa anterior.
  if (linkKey !== currentLink) {
    setCurrentLink(linkKey);
    if (formLink || applied.formId) {
      const next = { ...emptyFilters(), formId: formLink?.formId };
      setDraft(next);
      setApplied(next);
    }
    setPage(0);
    setBoardPages({});
    setSelected(null);
    setCreating(false);
    setFilterError('');
  }

  useEffect(() => { setPage(0); setBoardPages({}); }, [multiple?.scopeKey]);
  useEffect(() => { if (!toast) return; const timer = window.setTimeout(() => setToast(''), 4500); return () => window.clearTimeout(timer); }, [toast]);

  const list = useQuery({
    queryKey: multiple ? ['crm', 'overview', 'opportunities', multiple.scopeKey, applied, page] : ['crm-opportunities', companyId, applied, page],
    queryFn: () => multiple ? api.crmOverviewOpportunities(multiple.param, applied, page, PAGE_SIZE) : api.crmOpportunities(companyId, applied, page, PAGE_SIZE),
    enabled: canList,
    refetchInterval: view === 'board' ? BOARD_REFRESH_MS : false,
    refetchOnWindowFocus: view === 'board',
  });
  const formOptions = useQuery({
    queryKey: multiple ? ['crm', 'overview', 'form-options', multiple.scopeKey] : ['crm-form-options', companyId],
    queryFn: () => multiple ? api.crmOverviewFormOptions(multiple.param) : api.crmFormOptions(companyId),
    enabled: canList,
  });
  const countFilters = useMemo(() => {
    const { status: _status, ...rest } = applied;
    return rest;
  }, [applied]);
  const statusCounts = useQueries({
    queries: CRM_STATUSES.map(({ value }) => {
      const columnPage = view === 'board' ? boardPages[value] ?? 0 : 0;
      const size = view === 'board' ? KANBAN_PAGE_SIZE : 1;
      const filters = { ...countFilters, status: value };
      const key = multiple ? ['crm', 'overview', 'status-count', multiple.scopeKey] : ['crm-status-count', companyId];
      return {
        queryKey: [...key, countFilters, value, columnPage, size],
        queryFn: () => multiple
          ? api.crmOverviewOpportunities(multiple.param, filters, columnPage, size)
          : api.crmOpportunities(companyId, filters, columnPage, size),
        enabled: canList,
        staleTime: 15_000,
        refetchInterval: view === 'board' ? BOARD_REFRESH_MS : false,
        refetchOnWindowFocus: view === 'board',
      };
    }),
  });
  const columnsByStatus = new Map(CRM_STATUSES.map(({ value }, index) => {
    const query = statusCounts[index];
    return [value, { data: query.data, isError: query.isError, isPending: query.isPending, retry: () => { void query.refetch(); } }];
  }));
  useOverviewFallback(multiple, scope.clear, [list.error, formOptions.error, ...statusCounts.map(query => query.error)].find(isOverviewForbidden), setToast);
  const logout = useMutation({ mutationFn: api.logout, onSuccess: () => { sessionStorage.removeItem('gestaonf.companyId'); queryClient.clear(); window.location.assign('/crm'); } });
  const pageCount = list.data ? Math.max(1, Math.ceil(list.data.total / PAGE_SIZE)) : 1;
  const activeFilterCount = countAppliedFilters(applied, { periodBy: applied.periodBy });
  const filtered = activeFilterCount > 0;
  const isRefreshing = list.isFetching || statusCounts.some((query) => query.isFetching);
  const move = useMutation({
    mutationFn: ({ card, status }: { card: CrmOpportunity; status: CrmStatus }) =>
      api.updateCrmStatus(card.companyId, card.id, { expectedVersion: card.version, status }),
    onSuccess: (updated, { card }) => {
      setToast(`${card.lead.name} movido para ${statusLabel(updated.commercialStatus)}.`);
    },
    onSettled: (_updated, _error, { card }) => Promise.all([
      refreshLists(card.companyId),
      queryClient.invalidateQueries({ queryKey: ['crm-opportunity', card.companyId, card.id] }),
      queryClient.invalidateQueries({ queryKey: ['crm-history', card.companyId, card.contactId] }),
    ]),
  });

  function canMove(card: CrmOpportunity) {
    const inScope = multiple ? multiple.ids.includes(card.companyId) : companyId === card.companyId;
    return inScope && !card.archivedAt && permissionView(companies.data, card.companyId).can('crm.edit');
  }

  async function moveCard(card: CrmOpportunity, status: CrmStatus) {
    if (move.isPending || !canMove(card) || status === card.commercialStatus) return false;
    setToast('');
    try {
      await move.mutateAsync({ card, status });
      return true;
    } catch {
      return false;
    }
  }

  function changeCompany(next: string) {
    clearFormLink();
    scope.clear();
    sessionStorage.setItem('gestaonf.companyId', next);
    setStoredCompany(next);
    setDraft(emptyFilters()); setApplied(emptyFilters()); setPage(0); setSelected(null); setCreating(false); setToast('');
    setBoardPages({});
  }
  function openCreate() {
    setCreateCompanyId(leadOptions ? (leadOptions.length === 1 ? leadOptions[0].id : '') : companyId);
    setCreating(true);
  }
  function changeDraft<K extends keyof CrmFilters>(key: K, value: CrmFilters[K]) {
    setDraft((current) => ({ ...current, [key]: value }));
    setFilterError('');
  }
  function applyFilters(event: FormEvent) {
    event.preventDefault();
    if (draft.from && draft.to && draft.from > draft.to) { setFilterError('A data inicial deve ser anterior à data final.'); return; }
    if (!draft.formId) clearFormLink();
    setApplied({
      periodBy: draft.periodBy ?? 'ENTRY_RECEIVED',
      ...(draft.search?.trim() ? { search: draft.search.trim() } : {}),
      ...(draft.status ? { status: draft.status } : {}),
      ...(draft.utmCampaign?.trim() ? { utmCampaign: draft.utmCampaign.trim() } : {}),
      ...(draft.formId ? { formId: draft.formId } : {}),
      ...(draft.from ? { from: draft.from } : {}),
      ...(draft.to ? { to: draft.to } : {}),
    });
    setPage(0); setBoardPages({}); setFilterError('');
  }
  function clearFormLink() {
    if (!params.has('formulario')) return;
    setDismissedLink(location.key);
    const next = new URLSearchParams(params);
    next.delete('formulario');
    next.delete('empresa');
    setParams(next, { replace: true });
  }
  function clearFilters() { clearFormLink(); setDraft(emptyFilters()); setApplied(emptyFilters()); setPage(0); setBoardPages({}); setFilterError(''); }
  const pickerScope = {
    ...scope, multiple,
    selectAll: () => { if (formLink) clearFilters(); scope.selectAll(); },
    selectMany: (ids: string[]) => { if (formLink) clearFilters(); scope.selectMany(ids); },
  };
  function chooseStatus(status: CrmStatus | undefined) {
    const next = applied.status === status ? undefined : status;
    setDraft((current) => ({ ...current, status: next }));
    setApplied((current) => ({ ...current, status: next }));
    setPage(0);
  }
  function refreshLists(target: string) {
    return Promise.all([queryClient.invalidateQueries({ queryKey: ['crm-opportunities', target] }),
      queryClient.invalidateQueries({ queryKey: ['crm-status-count', target] }), queryClient.invalidateQueries({ queryKey: ['crm', 'overview'] })]);
  }
  async function created(result: CrmCreateResult) {
    setCreating(false);
    await refreshLists(leadCompanyId);
    setToast('Lead adicionado e card criado em Novo lead.');
    try {
      const detail = await api.crmOpportunity(leadCompanyId, result.opportunityId);
      setSelected(detail);
    } catch { /* A lista atualizada continua disponível caso o detalhe falhe. */ }
  }
  function changed(message: string) {
    setToast(message);
    if (selected) void refreshLists(selected.companyId);
  }

  return <WorkspaceLayout user={user} companies={companies.data} companyId={companyId} onCompanyChange={changeCompany} allowMultiple scope={pickerScope} onLogout={() => logout.mutate()} loggingOut={logout.isPending} className="crm-workspace">
    <main id="workspace-main" className="crm-main" tabIndex={-1}>
      <h1 className="sr-only">Leads</h1>

      <section className="crm-cadence" aria-labelledby="crm-cadence-title">
        <div className="crm-cadence__intro"><span>VISÃO DO FUNIL</span><h2 id="crm-cadence-title"><button type="button" onClick={() => chooseStatus(undefined)} aria-label="Ritmo comercial: mostrar todos os status">Ritmo comercial</button></h2><p>Selecione uma etapa para examinar os cards.</p><div><strong>{list.data?.summary.total ?? '-'}</strong><span>negociações no filtro atual</span></div></div>
        <div className="crm-cadence__stages">{statusOrder.statuses.map(({ value, short }, index) => (
          <button key={value} type="button" draggable aria-keyshortcuts={STATUS_REORDER_SHORTCUTS}
            className={`crm-stage crm-stage--${value.toLowerCase()}${applied.status === value ? ' is-active' : ''}${statusOrder.classes(value)}`}
            onClick={() => chooseStatus(value)} aria-pressed={applied.status === value}
            onDragStart={(event) => statusOrder.start(event, value)}
            onDragEnd={statusOrder.end}
            onDragOver={(event) => statusOrder.over(event, value)}
            onDragLeave={(event) => statusOrder.leave(event, value)}
            onDrop={(event) => statusOrder.drop(event, value)}
            onKeyDown={(event) => statusOrder.keyDown(event, value)}>
            <span>{String(index + 1).padStart(2, '0')}</span>
            <strong>{columnsByStatus.get(value)?.data?.total ?? '-'}</strong>
            <small>{short}</small>
          </button>
        ))}</div>
      </section>

      <section className="crm-ledger" aria-labelledby="crm-list-title">
        <header className="crm-ledger__heading">
          <div>
            <span className="crm-ledger__accent" />
            <div><h2 id="crm-list-title">Negociações</h2>
              <p>{list.data ? `${list.data.total} ${list.data.total === 1 ? 'card encontrado' : 'cards encontrados'}` : list.isPending ? 'Carregando banco de leads…' : ''}</p>
            </div>
            <FilterButton control={filterPanel} count={activeFilterCount} />
          </div>
          <div className="crm-ledger__side">
            <div className="crm-ledger__total"><span>Total dos preços sugeridos</span><strong>{list.data ? money(list.data.summary.servicePriceTotal) : '-'}</strong></div>
            <div className="crm-toolbar">
              <div className="crm-view-switch" role="group" aria-label="Visualização de negociações">
                <button type="button" onClick={() => setView('board')} aria-pressed={view === 'board'}><Columns3 size={16} aria-hidden="true" /> Quadro</button>
                <button type="button" onClick={() => setView('list')} aria-pressed={view === 'list'}><List size={16} aria-hidden="true" /> Lista</button>
              </div>
              <Link to="/agenda" className="crm-refresh"><CalendarDays size={16} /> Agenda</Link>
              <button type="button" className="crm-refresh" onClick={() => { list.refetch(); statusCounts.forEach((query) => query.refetch()); }} disabled={isRefreshing || !canList}><RefreshCw size={16} className={isRefreshing ? 'is-spinning' : ''} /> Atualizar</button>
              {canCreate && <button type="button" className="button button--primary" onClick={openCreate}><Plus size={16} /> Novo lead</button>}
            </div>
          </div>
        </header>
        <FilterPanel control={filterPanel}>
          <div className="crm-filters crm-filters--panel">
            <form onSubmit={applyFilters}>
              <label className="crm-filter-field crm-filter-field--search"><span>Lead, empresa, telefone ou e-mail</span><span className="crm-input-icon"><Search size={15} /><input value={draft.search ?? ''} onChange={(event) => changeDraft('search', event.target.value)} placeholder="Buscar no banco de leads" maxLength={100} /></span></label>
              <label className="crm-filter-field"><span>Situação comercial</span><span className="crm-native-select"><select value={draft.status ?? ''} onChange={(event) => changeDraft('status', (event.target.value || undefined) as CrmStatus | undefined)}><option value="">Todas</option>{CRM_STATUSES.map((status) => <option key={status.value} value={status.value}>{status.label}</option>)}</select><ChevronDown size={15} /></span></label>
              <label className="crm-filter-field"><span>Campanha</span><input value={draft.utmCampaign ?? ''} onChange={(event) => changeDraft('utmCampaign', event.target.value)} placeholder="Ex.: campanha_outubro" maxLength={200} /></label>
              <label className="crm-filter-field"><span>Formulário</span><span className="crm-native-select">
                <select value={draft.formId ?? ''} onChange={(event) => changeDraft('formId', event.target.value || undefined)}>
                  <option value="">Todos</option>
                  {formOptions.data?.items.map((item) => {
                    const companyName = multiple ? companyById.get(item.companyId)?.tradeName : undefined;
                    return <option key={item.id} value={item.id}>{item.name}{item.deleted ? ' (excluído)' : ''}{companyName ? ` · ${companyName}` : ''}</option>;
                  })}
                </select><ChevronDown size={15} /></span></label>
              <label className="crm-filter-field"><span>Período por</span><span className="crm-native-select"><select value={draft.periodBy ?? 'ENTRY_RECEIVED'} onChange={(event) => changeDraft('periodBy', event.target.value as CrmFilters['periodBy'])}><option value="ENTRY_RECEIVED">Entrada do lead</option><option value="CONTACT_CREATED">Criação do contato</option></select><ChevronDown size={15} /></span></label>
              <label className="crm-filter-field"><span>Data inicial</span><input type="date" value={draft.from ?? ''} onChange={(event) => changeDraft('from', event.target.value)} /></label>
              <label className="crm-filter-field"><span>Data final</span><input type="date" value={draft.to ?? ''} onChange={(event) => changeDraft('to', event.target.value)} /></label>
              {filterError && <p className="crm-filters__error" role="alert">{filterError}</p>}
              <div className="crm-filters__actions"><button type="button" onClick={clearFilters}><RotateCcw size={14} /> Limpar</button><button type="submit" className="button button--primary"><Search size={15} /> Aplicar filtros</button></div>
            </form>
          </div>
        </FilterPanel>
        {view === 'board' ? <>
          {move.isError && <p className="crm-kanban__error" role="alert">
            {move.error instanceof Error ? move.error.message : 'Não foi possível mover a negociação.'}
          </p>}
          <CrmKanban key={JSON.stringify([multiple?.scopeKey ?? companyId, applied])}
            columns={columnsByStatus} statusOrder={statusOrder}
            pages={boardPages} statusFilter={applied.status} pendingId={move.isPending ? move.variables?.card.id : undefined}
            canMove={canMove} companyName={(id) => multiple ? companyById.get(id)?.tradeName : undefined}
            onOpen={setSelected} onMove={moveCard}
            onPage={(status, columnPage) => setBoardPages((current) => ({ ...current, [status]: columnPage }))} />
        </> : list.isPending ? <div className="crm-loading" aria-label="Carregando negociações"><div /><div /><div /><div /></div> : list.isError ? <div className="crm-empty" role="alert"><AlertCircle size={28} /><h3>Não foi possível carregar o CRM</h3><p>Confira sua conexão e tente novamente.</p><button type="button" className="button button--secondary" onClick={() => list.refetch()}>Tentar novamente</button></div> : list.data.items.length === 0 ? <div className="crm-empty"><span><UsersRound size={27} /></span><h3>{filtered ? 'Nenhum card encontrado' : 'Seu banco de leads começa aqui'}</h3><p>{filtered ? 'Altere os filtros para ampliar a busca.' : 'Adicione o primeiro contato para criar automaticamente uma negociação.'}</p>{(filtered || canCreate) && <button type="button" className="button button--primary" onClick={filtered ? clearFilters : openCreate}>{filtered ? 'Limpar filtros' : <><Plus size={15} /> Adicionar lead</>}</button>}</div> : <>
          <div className="crm-table-scroll"><table className="crm-table"><thead><tr><th>Lead</th><th>Negociação</th><th>Situação</th><th>Preço do serviço</th><th>Origem</th><th>Última atividade</th><th aria-label="Abrir" /></tr></thead><tbody>{list.data.items.map((opportunity) => <tr key={opportunity.id} onClick={() => setSelected(opportunity)}><td><button type="button" className="crm-lead-link" onClick={() => setSelected(opportunity)}>{opportunity.lead.name}</button><small>{opportunity.lead.organizationName || 'Contato individual'}</small></td><td>{multiple && <small className="crm-card__company">{companyById.get(opportunity.companyId)?.tradeName}</small>}<strong>{opportunity.title}</strong><small>Entrada {shortDateTime(opportunity.origin.receivedAt)}</small></td><td><span className={`crm-status crm-status--${opportunity.commercialStatus.toLowerCase()}`}>{statusLabel(opportunity.commercialStatus)}</span></td><td className="crm-table__money">{money(opportunity.servicePrice)}</td><td><span className="crm-origin-label">{originLabel(opportunity.origin)}</span></td><td><span className="crm-last-activity"><CalendarDays size={14} /> {shortDateTime(opportunity.lastActivityAt)}</span></td><td><button type="button" className="crm-row-open" aria-label={`Abrir negociação de ${opportunity.lead.name}`} onClick={(event) => { event.stopPropagation(); setSelected(opportunity); }}><ArrowRight size={17} /></button></td></tr>)}</tbody></table></div>
          <div className="crm-mobile-list">{list.data.items.map((opportunity) => <button type="button" key={opportunity.id} className="crm-mobile-card" onClick={() => setSelected(opportunity)}><span className="crm-mobile-card__head"><span>{multiple && <small className="crm-card__company">{companyById.get(opportunity.companyId)?.tradeName}</small>}<strong>{opportunity.lead.name}</strong><small>{opportunity.lead.organizationName || opportunity.title}</small></span><span className={`crm-status crm-status--${opportunity.commercialStatus.toLowerCase()}`}>{statusLabel(opportunity.commercialStatus)}</span></span><span className="crm-mobile-card__meta"><span><BriefcaseBusiness size={14} /> {opportunity.title}</span><strong>{money(opportunity.servicePrice)}</strong></span><span className="crm-mobile-card__foot"><span>{originLabel(opportunity.origin)}</span><span>{shortDateTime(opportunity.lastActivityAt)} <ArrowRight size={14} /></span></span></button>)}</div>
          <footer className="crm-ledger__footer"><span>Exibindo {page * PAGE_SIZE + 1}–{Math.min((page + 1) * PAGE_SIZE, list.data.total)} de {list.data.total}</span><div><button type="button" aria-label="Página anterior" disabled={page === 0} onClick={() => setPage((value) => value - 1)}><ChevronLeft size={16} /></button><span>{page + 1} de {pageCount}</span><button type="button" aria-label="Próxima página" disabled={page + 1 >= pageCount} onClick={() => setPage((value) => value + 1)}><ChevronRight size={16} /></button></div></footer>
        </>}
      </section>
    </main>
    {creating && canCreate && <CrmLeadModal key={leadCompanyId} companyId={leadCompanyId} companyChoice={leadOptions ? { options: leadOptions, onChange: setCreateCompanyId } : undefined} onClose={() => setCreating(false)} onCreated={created} />}
    {selected && (multiple ? multiple.ids.includes(selected.companyId) : selected.companyId === companyId)
      && permissionView(companies.data, selected.companyId).can('crm.access') && <CrmOpportunityModal companyId={selected.companyId} opportunity={selected} onClose={() => setSelected(null)} onChanged={changed} />}
    {toast && <div className="action-toast" role="status"><div className="action-toast__body"><strong>CRM</strong><span>{toast}</span></div></div>}
  </WorkspaceLayout>;
}
