import { useCallback, useEffect, useRef, useState } from 'react';
import { useReadOnlyCompanyIds } from '../billing/useReadOnlyCompanyIds';
import type { FormEvent } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertCircle, Building2, ChevronLeft, ChevronRight, CircleCheck, Pencil, Plus, Search, XCircle } from 'lucide-react';
import { api, ApiError, type Service, type ServiceInput, type Company, type User } from '../../api/client';
import { CompanyFilter } from '../../components/CompanyFilter';
import { possibleCreationCompanies, useCompanyFilter, type CompanySelection } from '../../components/company-filter';
import { WorkspaceLayout } from '../../components/WorkspaceLayout';
import { ActionToast } from '../../components/ActionToast';
import { openListItem } from '../../utils/open-list-item';
import { permissionView, companiesWithPermissions } from '../permissions/usePermissions';
import { ServiceForm, type ServiceMunicipalCode } from './ServiceForm';

type DrawerState = { mode: 'create'; companyId: string; choices: Company[] } | { mode: 'edit'; service: Service } | null;
type ServiceStatus = 'ACTIVE' | 'INACTIVE';
type SearchRequest = { term: string; status: ServiceStatus; page: number; serial: number };
type ViewContext = { scopeKey: string; request: SearchRequest | null };
type Toast = { id: number; title: string; description: string; tone: 'success' | 'error' };
const PAGE_SIZE = 10;

function formatPrice(value: string | null): string {
  if (value === null) return 'Não informado';
  return new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' }).format(Number(value));
}

type ServiceActions = Readonly<{ edit: boolean; deactivate: boolean }>;

function MobileServiceList({ items, can, onEdit, onInactivate, onReactivate, reactivating }: {
  items: Service[];
  can: (item: Service) => ServiceActions;
  onEdit: (service: Service) => void;
  onInactivate: (service: Service) => void;
  onReactivate: (service: Service) => void;
  reactivating: boolean;
}) {
  const readOnly = useReadOnlyCompanyIds();
  return <div className="mobile-customer-list">{items.map((service) => <article className={`mobile-customer list-item-open${readOnly.has(service.companyId) ? ' is-readonly' : ''}`} key={service.id} onClick={openListItem}>
    <div className="mobile-customer__head"><div className="mobile-customer__identity"><strong>{service.name}</strong><small>{service.internalCode || 'Sem código interno'}</small></div><span className={`status-pill ${service.status === 'ACTIVE' ? 'status-pill--active' : 'status-pill--inactive'}`}>{service.status === 'ACTIVE' ? 'Ativo' : 'Inativo'}</span></div>
    <div className="mobile-customer__details"><div><span>VALOR SUGERIDO</span><strong>{formatPrice(service.suggestedUnitPrice)}</strong></div><div><span>CLASSIFICAÇÃO</span><strong>{service.nationalTaxCode ? `cTribNac ${service.nationalTaxCode}` : 'Pendente'}</strong></div></div>
    <div className="mobile-customer__actions">{can(service).edit && <button type="button" data-row-open aria-haspopup="dialog" onClick={() => onEdit(service)}><Pencil size={15} /> Editar</button>}{can(service).deactivate && (service.status === 'ACTIVE' ? <button type="button" onClick={() => onInactivate(service)}><XCircle size={15} /> Inativar</button> : <button type="button" onClick={() => onReactivate(service)} disabled={reactivating}><CircleCheck size={15} /> Reativar</button>)}</div>
  </article>)}</div>;
}

export function ServicesPage({ user }: { user: User }) {
  const queryClient = useQueryClient();
  const searchSequence = useRef(0);
  const toastSequence = useRef(0);
  const companies = useQuery({ queryKey: ['companies'], queryFn: api.companies });
  const readOnly = useReadOnlyCompanyIds();
  const eligible = companies.data && companiesWithPermissions(companies.data, ['services.access']);
  const companyFilter = useCompanyFilter(user.id, 'services', eligible, 'consolidated');
  const { scope } = companyFilter;
  const scopeKey = scope.kind === 'none' ? 'none' : scope.key;
  const companyId = scope.kind === 'single' ? scope.companyId : '';
  const choices = possibleCreationCompanies(companies.data ?? [], scope, ['services.access', 'services.create']);
  const canCreate = choices.length > 0;
  const creationScopeCompanies = possibleCreationCompanies(companies.data ?? [], scope, ['services.access']);
  const can = (item: Service): ServiceActions => {
    const access = permissionView(companies.data, item.companyId);
    return { edit: access.can('services.edit'), deactivate: access.can('services.deactivate') };
  };
  const [inputSearch, setInputSearch] = useState('');
  const [selectedStatus, setSelectedStatus] = useState<ServiceStatus>('ACTIVE');
  const [searchRequest, setSearchRequest] = useState<SearchRequest | null>(null);
  const [drawer, setDrawer] = useState<DrawerState>(null);
  const [confirmService, setConfirmService] = useState<Service | null>(null);
  const [toast, setToast] = useState<Toast | null>(null);

  useEffect(() => {
    if (!toast) return;
    const timer = window.setTimeout(() => setToast(null), 5_000);
    return () => window.clearTimeout(timer);
  }, [toast]);

  function showToast(title: string, description: string, tone: Toast['tone'] = 'success') {
    setToast({ id: ++toastSequence.current, title, description, tone });
  }

  const [resolvedScopeKey, setResolvedScopeKey] = useState(scopeKey);
  if (resolvedScopeKey !== scopeKey) {
    setResolvedScopeKey(scopeKey);
    setSearchRequest(current => current && ({ ...current, page: 0, serial: ++searchSequence.current }));
  }
  const view = useRef<ViewContext>({ scopeKey, request: searchRequest });
  if (view.current.scopeKey !== scopeKey || view.current.request !== searchRequest) view.current = { scopeKey, request: searchRequest };
  const listKey = ['services', user.id, scopeKey, searchRequest?.status, searchRequest?.term, searchRequest?.page, searchRequest?.serial] as const;
  const list = useQuery({
    queryKey: listKey,
    queryFn: () => scope.kind === 'all' ? api.servicesOverview({ companies: 'all' }, { search: searchRequest!.term, status: searchRequest!.status, page: searchRequest!.page, limit: PAGE_SIZE })
      : api.services(companyId, { search: searchRequest!.term, status: searchRequest!.status, page: searchRequest!.page, limit: PAGE_SIZE }),
    enabled: scope.kind !== 'none' && !!searchRequest && searchRequest.status === selectedStatus,
  });
  useEffect(() => { if (!list.isFetching && list.error instanceof ApiError && list.error.status === 403) companyFilter.revokeSelection(list.error); }, [list.error, list.isFetching, companyFilter.revokeSelection]);
  function refreshCatalog(target: string) {
    void queryClient.invalidateQueries({ queryKey: ['services'] });
    void queryClient.invalidateQueries({ queryKey: ['crm-services', target] });
  }
  const drawerCompanyId = drawer?.mode === 'edit' ? drawer.service.companyId : drawer?.companyId ?? '';
  const liveDrawerChoices = drawer?.mode === 'create'
    ? companiesWithPermissions(companies.data ?? [], ['services.access', 'services.create']).filter(company => drawer.choices.some(choice => choice.id === company.id)) : [];
  const saveMutation = useMutation({
    mutationFn: async ({ input, id, companyId: target, municipalCode }: { input: ServiceInput; id?: string; companyId: string; municipalCode: ServiceMunicipalCode | null; context: ViewContext; operation: DrawerState }) => {
      const currentAccess = permissionView(companies.data, target);
      if (!currentAccess.can('services.access') || !currentAccess.can(id ? 'services.edit' : 'services.create')) throw new ApiError(403, 'O acesso à empresa deste cadastro foi alterado.');
      const service = id ? await api.updateService(target, id, input) : await api.createService(target, input);
      let municipalSaved = true;
      if (municipalCode?.changed) {
        try {
          if (municipalCode.code) await api.upsertMunicipalTaxCode(target, service.id, municipalCode.municipalityIbgeCode, municipalCode.code);
          else await api.removeMunicipalTaxCode(target, service.id, municipalCode.municipalityIbgeCode);
        } catch { municipalSaved = false; }
        await queryClient.invalidateQueries({ queryKey: ['municipal-tax-codes', target, service.id] });
      }
      return { service, municipalSaved };
    },
    onSuccess: ({ service, municipalSaved }, variables) => {
      refreshCatalog(variables.companyId);
      setDrawer(current => current === variables.operation ? null : current);
      if (variables.context === view.current) { showToast(variables.id ? 'Alterações salvas' : 'Serviço cadastrado', municipalSaved ? `Cadastro de ${service.name} salvo.` : `${service.name} foi salvo, mas o código municipal não. Abra o serviço e tente de novo.`, municipalSaved ? 'success' : 'error'); }
    },
  });
  const inactivateMutation = useMutation({
    mutationFn: ({ item }: { item: Service; context: ViewContext }) => {
      const access = permissionView(companies.data, item.companyId);
      if (!access.can('services.access') || !access.can('services.deactivate')) throw new ApiError(403, 'Acesso alterado.');
      return api.inactivateService(item.companyId, item.id);
    },
    onSuccess: (_result, { item, context }) => {
      refreshCatalog(item.companyId);
      setConfirmService(current => current?.id === item.id && current.companyId === item.companyId ? null : current);
      if (context === view.current) showToast('Cadastro inativado', `${item.name} foi movido para Inativos.`);
    },
  });
  const reactivateMutation = useMutation({
    mutationFn: ({ item }: { item: Service; context: ViewContext }) => {
      const access = permissionView(companies.data, item.companyId);
      if (!access.can('services.access') || !access.can('services.deactivate')) throw new ApiError(403, 'Acesso alterado.');
      return api.updateService(item.companyId, item.id, { status: 'ACTIVE' });
    },
    onSuccess: (item, { context }) => { refreshCatalog(item.companyId); if (context === view.current) showToast('Cadastro reativado', `${item.name} foi movido para Ativos.`); },
    onError: (error, { context }) => { if (context === view.current) showToast('Não foi possível reativar', error.message, 'error'); },
  });
  const logout = useMutation({
    mutationFn: api.logout,
    onSuccess: () => { queryClient.clear(); window.location.assign('/serviço'); },
  });

  const closeDrawer = useCallback(() => { if (!saveMutation.isPending) setDrawer(null); }, [saveMutation.isPending]);
  const openCreate = () => { saveMutation.reset(); setDrawer({ mode: 'create', companyId: choices.length === 1 ? choices[0].id : '', choices: creationScopeCompanies }); };
  const openEdit = (service: Service) => { saveMutation.reset(); setDrawer({ mode: 'edit', service }); };
  const openInactivate = (service: Service) => { inactivateMutation.reset(); setConfirmService(service); };
  const lastPage = Math.max(0, Math.ceil((list.data?.total ?? 0) / PAGE_SIZE) - 1);
  const currentPage = searchRequest?.page ?? 0;

  function searchServices(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (scope.kind === 'none') return;
    setSearchRequest({ term: inputSearch.trim(), status: selectedStatus, page: 0, serial: ++searchSequence.current });
  }

  function changeStatus(status: ServiceStatus) {
    if (status === selectedStatus) return;
    setSelectedStatus(status);
    setSearchRequest(current => current && ({ ...current, status, page: 0, serial: ++searchSequence.current }));
  }

  function changeCompany(next: CompanySelection) {
    companyFilter.setSelection(next);
    setToast(null);
  }

  return <WorkspaceLayout user={user} companies={companies.data} operationCompanyId={drawerCompanyId || confirmService?.companyId} supportCompanyId={scope.kind === 'single' ? scope.companyId : undefined} onLogout={() => logout.mutate()} loggingOut={logout.isPending} className="service-workspace">
    <main id="workspace-main" className="client-workspace__main" tabIndex={-1}>
      {companyFilter.announcement && <p role="status">{companyFilter.announcement}</p>}
      {companies.isError && <div className="notice notice--error" role="alert"><AlertCircle size={18} /> Não foi possível carregar as empresas. <button onClick={() => companies.refetch()}>Tentar novamente</button></div>}
      {companies.data?.length === 0 && <div className="empty-panel"><Building2 size={28} /><h2>Nenhuma empresa disponível</h2><p>Seu usuário ainda não possui vínculo ativo com uma empresa.</p></div>}
      {<section className="client-panel" aria-labelledby="service-panel-title">
        <div className="client-panel__title"><h1 id="service-panel-title">Serviços</h1></div>
        <div className="client-panel__rule" />
        <form className="client-search catalog-search" onSubmit={searchServices} role="search">
          <CompanyFilter className="catalog-search__company field" companies={eligible ?? []} value={companyFilter.filterSelection} onChange={changeCompany} />
          <input aria-label="Buscar serviços" value={inputSearch} onChange={(event) => setInputSearch(event.target.value)} placeholder="Pesquise por nome, código interno ou cTribNac" />
          <button type="submit" aria-label="Pesquisar serviços" title="Pesquisar serviços"><Search size={18} strokeWidth={2.4} /></button>
        </form>
        <div className="client-panel__actions">
          <div className="client-status-tabs" role="group" aria-label="Situação dos serviços">
            <button type="button" className={selectedStatus === 'ACTIVE' ? 'is-selected' : ''} aria-pressed={selectedStatus === 'ACTIVE'} onClick={() => changeStatus('ACTIVE')}>Ativos</button>
            <button type="button" className={selectedStatus === 'INACTIVE' ? 'is-selected' : ''} aria-pressed={selectedStatus === 'INACTIVE'} onClick={() => changeStatus('INACTIVE')}>Inativos</button>
          </div>
          {canCreate && <button type="button" className="client-new-button" aria-label="Novo serviço" onClick={openCreate}><Plus size={16} /> Novo</button>}
        </div>

        {searchRequest && searchRequest.status === selectedStatus && <div className="client-results" aria-live="polite">
          {companyFilter.revalidationBlocked ? <div className="empty-panel" role="alert">Não foi possível validar o acesso das empresas. <button type="button" onClick={companyFilter.retryScope}>Tentar novamente</button></div> : list.isPending ? <div className="table-loading" aria-label="Carregando serviços"><div /><div /><div /></div> : list.isError ? <div className="empty-panel" role="alert"><AlertCircle size={28} /><h2>Não foi possível carregar os serviços</h2><p>{list.error instanceof ApiError ? list.error.message : 'Tente novamente pela lupa.'}</p><button type="button" onClick={() => list.refetch()}>Tentar novamente</button></div> : <>
            <div className="client-results__heading"><h2>Resultados da pesquisa</h2><span>{list.data.total} {list.data.total === 1 ? 'serviço' : 'serviços'}</span></div>
            {!list.data.items.length ? <div className="client-results__empty"><Search size={23} /><p>{list.data.total ? 'Nenhum serviço nesta página.' : `Nenhum serviço ${selectedStatus === 'INACTIVE' ? 'inativo' : 'ativo'} encontrado.`}</p><span>{list.data.total ? 'Volte à página anterior ou faça uma nova pesquisa.' : searchRequest.term ? 'Experimente outro nome ou código.' : selectedStatus === 'INACTIVE' ? 'Os serviços inativados aparecerão aqui.' : 'Cadastre um serviço pelo botão Novo serviço.'}</span></div> : <>
              <div className="table-scroll"><table className="customers-table services-table"><thead><tr><th>SERVIÇO</th><th>CÓDIGO</th><th>VALOR SUGERIDO</th><th>CLASSIFICAÇÃO</th><th>SITUAÇÃO</th><th className="align-right">AÇÕES</th></tr></thead><tbody>{list.data.items.map((service) => <tr className={`list-item-open${readOnly.has(service.companyId) ? ' is-readonly' : ''}`} key={service.id} onClick={openListItem}><td><div className="customer-cell"><div><strong title={service.name}>{service.name}</strong>{service.description && <span>{service.description}</span>}</div></div></td><td className="mono-cell">{service.internalCode || <span className="muted-text">Não informado</span>}</td><td>{service.suggestedUnitPrice ? formatPrice(service.suggestedUnitPrice) : <span className="muted-text">Não informado</span>}</td><td>{service.nationalTaxCode ? <span className="service-tax-code">cTribNac {service.nationalTaxCode}</span> : <span className="service-classification-pending">Pendente</span>}</td><td><span className={`status-pill ${service.status === 'ACTIVE' ? 'status-pill--active' : 'status-pill--inactive'}`}>{service.status === 'ACTIVE' ? 'Ativo' : 'Inativo'}</span></td><td><div className="row-actions">{can(service).edit && <button type="button" className="table-action" data-row-open aria-haspopup="dialog" onClick={() => openEdit(service)} title={`Editar ${service.name}`} aria-label={`Editar ${service.name}`}><Pencil size={16} /></button>}{can(service).deactivate && (service.status === 'ACTIVE' ? <button type="button" className="table-action table-action--danger" onClick={() => openInactivate(service)} title={`Inativar ${service.name}`} aria-label={`Inativar ${service.name}`}><XCircle size={17} /></button> : <button type="button" className="table-action" onClick={() => reactivateMutation.mutate({ item: service, context: view.current })} disabled={reactivateMutation.isPending} title={`Reativar ${service.name}`} aria-label={`Reativar ${service.name}`}><CircleCheck size={17} /></button>)}</div></td></tr>)}</tbody></table></div>
              <MobileServiceList items={list.data.items} can={can} onEdit={openEdit} onInactivate={openInactivate} onReactivate={(service) => reactivateMutation.mutate({ item: service, context: view.current })} reactivating={reactivateMutation.isPending} />
            </>}
            {list.data.total > 0 && <div className="pagination"><span>{list.data.items.length ? <>Exibindo <strong>{currentPage * PAGE_SIZE + 1}–{Math.min((currentPage + 1) * PAGE_SIZE, list.data.total)}</strong> de <strong>{list.data.total}</strong></> : <>{list.data.total} {list.data.total === 1 ? 'serviço' : 'serviços'}</>}</span><div><button type="button" aria-label="Página anterior" disabled={currentPage === 0} onClick={() => setSearchRequest((current) => current && ({ ...current, page: current.page - 1 }))}><ChevronLeft size={17} /></button><span>Página {currentPage + 1} de {lastPage + 1}</span><button type="button" aria-label="Próxima página" disabled={currentPage >= lastPage} onClick={() => setSearchRequest((current) => current && ({ ...current, page: current.page + 1 }))}><ChevronRight size={17} /></button></div></div>}
          </>}
        </div>}
      </section>}
    </main>

    {drawer && <ServiceForm companyId={drawerCompanyId} canEditPrice={permissionView(companies.data, drawerCompanyId).can('services.edit_price')} companyChoice={drawer.mode === 'create' ? { companies: liveDrawerChoices, value: drawer.companyId, visible: (companies.data?.length ?? 0) > 1, onChange: id => setDrawer(current => current?.mode === 'create' ? { ...current, companyId: id } : current) } : undefined} service={drawer.mode === 'edit' ? drawer.service : undefined} onClose={closeDrawer} saving={saveMutation.isPending} saveError={saveMutation.error} onSave={(input, municipalCode, selectedCompanyId) => saveMutation.mutateAsync({ input, municipalCode, companyId: selectedCompanyId ?? drawerCompanyId, context: view.current, operation: drawer, id: drawer.mode === 'edit' ? drawer.service.id : undefined }).then(() => undefined)} />}

    {confirmService && <div className="modal-backdrop" onKeyDown={event => { if (event.key === 'Escape' && !inactivateMutation.isPending) setConfirmService(null); }}><div className="confirm-card" role="alertdialog" aria-modal="true" aria-labelledby="service-confirm-title" aria-describedby="service-confirm-description"><div className="confirm-card__icon"><XCircle size={24} /></div><h2 id="service-confirm-title">Inativar serviço?</h2><p id="service-confirm-description"><strong>{confirmService.name}</strong> ficará marcado como inativo. O cadastro e o histórico serão preservados.</p>{inactivateMutation.isError && <div className="inline-error" role="alert">{inactivateMutation.error instanceof Error ? inactivateMutation.error.message : 'Não foi possível inativar.'}</div>}<div className="confirm-card__actions"><button className="button button--secondary" data-workspace-close autoFocus onClick={() => setConfirmService(null)} disabled={inactivateMutation.isPending}>Cancelar</button><button className="button button--danger" onClick={() => inactivateMutation.mutate({ item: confirmService, context: view.current })} disabled={inactivateMutation.isPending}>{inactivateMutation.isPending ? 'Inativando...' : 'Inativar serviço'}</button></div></div></div>}
    <ActionToast notice={toast && { id: toast.id, title: toast.title, message: toast.description, tone: toast.tone, duration: 5000 }} />
  </WorkspaceLayout>;
}
