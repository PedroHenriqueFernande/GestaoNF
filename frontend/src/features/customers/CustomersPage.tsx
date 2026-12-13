import { useCallback, useEffect, useRef, useState } from 'react';
import { useReadOnlyCompanyIds } from '../billing/useReadOnlyCompanyIds';
import type { FormEvent } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate, useSearchParams } from 'react-router';
import { AlertCircle, Building2, ChevronLeft, ChevronRight, CircleCheck, FileText, Pencil, Plus, Search, UserRoundX } from 'lucide-react';
import { canProposeFromCustomer } from '../crm/proposal-permissions';
import { creationShortcutTarget, permissionView, companiesWithPermissions, quickActionCompanies } from '../permissions/usePermissions';
import { api, ApiError, type Customer, type CustomerInput, type Company, type User } from '../../api/client';
import { CompanyFilter } from '../../components/CompanyFilter';
import { possibleCreationCompanies, useCompanyFilter, type CompanySelection } from '../../components/company-filter';
import { WorkspaceLayout } from '../../components/WorkspaceLayout';
import { ActionToast } from '../../components/ActionToast';
import { openListItem } from '../../utils/open-list-item';
import { formatPhone, formatTaxId } from '../../utils/format';
import { CustomerForm } from './CustomerForm';
import { customerLookupKey } from './CustomerLookup';

type DrawerState = { mode: 'create'; companyId: string; choices: Company[] } | { mode: 'edit'; customer: Customer } | null;
type CustomerStatus = 'ACTIVE' | 'INACTIVE';
type SearchRequest = { term: string; status: CustomerStatus; page: number; serial: number };
type ViewContext = { scopeKey: string; request: SearchRequest | null };
type Toast = { id: number; title: string; description: string; tone: 'success' | 'error' };
const PAGE_SIZE = 10;

type CustomerActions = Readonly<{ edit: boolean; deactivate: boolean; proposal: boolean }>;

function CustomerName({ customer }: { customer: Customer }) {
  return <div className="customer-name">
    <strong title={customer.name}>{customer.name}</strong>
  </div>;
}

function MobileCustomerList({ items, can, onEdit, onInactivate, onReactivate, onProposal, reactivating }: {
  items: Customer[];
  can: (item: Customer) => CustomerActions;
  onEdit: (customer: Customer) => void;
  onInactivate: (customer: Customer) => void;
  onReactivate: (customer: Customer) => void;
  onProposal: (customer: Customer) => void;
  reactivating: boolean;
}) {
  const readOnly = useReadOnlyCompanyIds();
  return <div className="mobile-customer-list">{items.map((customer) => <article className={`mobile-customer list-item-open${readOnly.has(customer.companyId) ? ' is-readonly' : ''}`} key={customer.id} onClick={openListItem}>
    <div className="mobile-customer__head"><div className="mobile-customer__identity"><CustomerName customer={customer} /><small>{customer.isSupplier ? 'Fornecedor' : 'Cliente'}</small></div><span className={`status-pill ${customer.status === 'ACTIVE' ? 'status-pill--active' : 'status-pill--inactive'}`}>{customer.status === 'ACTIVE' ? 'Ativo' : 'Inativo'}</span></div>
    <div className="mobile-customer__details"><div><span>DOCUMENTO</span><strong>{customer.taxId ? formatTaxId(customer.taxId, customer.kind) : 'Não informado'}</strong></div><div><span>CONTATO</span><strong>{customer.email || customer.phone ? customer.email || formatPhone(customer.phone) : 'Não informado'}</strong></div></div>
    <div className="mobile-customer__actions">{can(customer).proposal && customer.status === 'ACTIVE' && <button type="button" onClick={() => onProposal(customer)}><FileText size={15} /> Criar proposta</button>}{can(customer).edit && <button type="button" data-row-open aria-haspopup="dialog" onClick={() => onEdit(customer)}><Pencil size={15} /> Editar</button>}{can(customer).deactivate && (customer.status === 'ACTIVE' ? <button type="button" onClick={() => onInactivate(customer)}><UserRoundX size={15} /> Inativar</button> : <button type="button" onClick={() => onReactivate(customer)} disabled={reactivating}><CircleCheck size={15} /> Reativar</button>)}</div>
  </article>)}</div>;
}

export function CustomersPage({ user }: { user: User }) {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const searchSequence = useRef(0);
  const toastSequence = useRef(0);
  const companies = useQuery({ queryKey: ['companies'], queryFn: api.companies });
  const readOnly = useReadOnlyCompanyIds();
  const eligible = companies.data && companiesWithPermissions(companies.data, ['customers.access']);
  const companyFilter = useCompanyFilter(user.id, 'customers', eligible, 'consolidated');
  const { scope } = companyFilter;
  const scopeKey = scope.kind === 'none' ? 'none' : scope.key;
  const companyId = scope.kind === 'single' ? scope.companyId : '';
  const choices = possibleCreationCompanies(companies.data ?? [], scope, ['customers.access', 'customers.create']);
  const canCreate = choices.length > 0;
  const creationScopeCompanies = possibleCreationCompanies(companies.data ?? [], scope, ['customers.access']);
  const can = (item: Customer): CustomerActions => {
    const access = permissionView(companies.data, item.companyId);
    return { edit: access.can('customers.edit'), deactivate: access.can('customers.deactivate'), proposal: canProposeFromCustomer(access) };
  };
  const [inputSearch, setInputSearch] = useState('');
  const [selectedStatus, setSelectedStatus] = useState<CustomerStatus>('ACTIVE');
  const [searchRequest, setSearchRequest] = useState<SearchRequest | null>(null);
  const [drawer, setDrawer] = useState<DrawerState>(null);
  const [confirmCustomer, setConfirmCustomer] = useState<Customer | null>(null);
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
  const listKey = ['customers', user.id, scopeKey, searchRequest?.status, searchRequest?.term, searchRequest?.page, searchRequest?.serial] as const;
  const list = useQuery({
    queryKey: listKey,
    queryFn: () => scope.kind === 'all' ? api.customersOverview({ companies: 'all' }, { search: searchRequest!.term, status: searchRequest!.status, page: searchRequest!.page, limit: PAGE_SIZE })
      : api.customers(companyId, { search: searchRequest!.term, status: searchRequest!.status, page: searchRequest!.page, limit: PAGE_SIZE }),
    enabled: scope.kind !== 'none' && !!searchRequest && searchRequest.status === selectedStatus,
  });
  useEffect(() => { if (!list.isFetching && list.error instanceof ApiError && list.error.status === 403) companyFilter.revokeSelection(list.error); }, [list.error, list.isFetching, companyFilter.revokeSelection]);
  function refreshCatalog(target: string) {
    void queryClient.invalidateQueries({ queryKey: ['customers'] });
    void queryClient.invalidateQueries({ queryKey: customerLookupKey(target) });
  }
  const drawerCompanyId = drawer?.mode === 'edit' ? drawer.customer.companyId : drawer?.companyId ?? '';
  const liveDrawerChoices = drawer?.mode === 'create'
    ? companiesWithPermissions(companies.data ?? [], ['customers.access', 'customers.create']).filter(company => drawer.choices.some(choice => choice.id === company.id)) : [];
  const saveMutation = useMutation({
    mutationFn: async ({ input, id, companyId: target }: { input: CustomerInput; id?: string; companyId: string; context: ViewContext; operation: DrawerState }) => {
      const currentAccess = permissionView(companies.data, target);
      if (!currentAccess.can('customers.access') || !currentAccess.can(id ? 'customers.edit' : 'customers.create')) throw new ApiError(403, 'O acesso à empresa deste cadastro foi alterado.');
      const saved = id ? await api.updateCustomer(target, id, input) : await api.createCustomer(target, input);
      return saved;
    },
    onSuccess: (customer, variables) => {
      refreshCatalog(variables.companyId);
      setDrawer(current => current === variables.operation ? null : current);
      if (variables.context === view.current) { showToast(variables.id ? 'Alterações salvas' : 'Cliente cadastrado', `Cadastro de ${customer.name} salvo.`); }
    },
  });
  const inactivateMutation = useMutation({
    mutationFn: ({ item }: { item: Customer; context: ViewContext }) => {
      const access = permissionView(companies.data, item.companyId);
      if (!access.can('customers.access') || !access.can('customers.deactivate')) throw new ApiError(403, 'Acesso alterado.');
      return api.inactivateCustomer(item.companyId, item.id);
    },
    onSuccess: (_result, { item, context }) => {
      refreshCatalog(item.companyId);
      setConfirmCustomer(current => current?.id === item.id && current.companyId === item.companyId ? null : current);
      if (context === view.current) showToast('Cadastro inativado', `${item.name} foi movido para Inativos.`);
    },
  });
  const reactivateMutation = useMutation({
    mutationFn: ({ item }: { item: Customer; context: ViewContext }) => {
      const access = permissionView(companies.data, item.companyId);
      if (!access.can('customers.access') || !access.can('customers.deactivate')) throw new ApiError(403, 'Acesso alterado.');
      return api.updateCustomer(item.companyId, item.id, { status: 'ACTIVE' });
    },
    onSuccess: (item, { context }) => { refreshCatalog(item.companyId); if (context === view.current) showToast('Cadastro reativado', `${item.name} foi movido para Ativos.`); },
    onError: (error, { context }) => { if (context === view.current) showToast('Não foi possível reativar', error.message, 'error'); },
  });
  const logout = useMutation({
    mutationFn: api.logout,
    onSuccess: () => { queryClient.clear(); window.location.assign('/Clientes'); },
  });

  const closeDrawer = useCallback(() => { if (!saveMutation.isPending) setDrawer(null); }, [saveMutation.isPending]);
  const openCreate = () => { saveMutation.reset(); setDrawer({ mode: 'create', companyId: choices.length === 1 ? choices[0].id : '', choices: creationScopeCompanies }); };
  useEffect(() => {
    if (params.get('novo') !== '1' || !companies.data) return;
    const shortcut = creationShortcutTarget(params, companies.data, 'customers');
    if (shortcut.kind === 'unavailable') showToast('Empresa do atalho indisponível', 'Nenhum cadastro foi aberto.', 'error');
    else if (!drawer && (shortcut.kind === 'company' || canCreate)) { saveMutation.reset(); const targets = shortcut.kind === 'company' ? quickActionCompanies(companies.data, 'customers', 'customers.create') : choices; setDrawer({ mode: 'create', companyId: shortcut.kind === 'company' ? shortcut.companyId : targets.length === 1 ? targets[0].id : '', choices: shortcut.kind === 'company' ? companiesWithPermissions(companies.data, ['customers.access']) : creationScopeCompanies }); }
    setParams((previous) => { const next = new URLSearchParams(previous); next.delete('novo'); if (shortcut.kind !== 'none') { next.delete('origem'); next.delete('empresa'); } return next; }, { replace: true });
  }, [params, setParams, companyId, companies.data, drawer, saveMutation, canCreate]);
  const openEdit = (customer: Customer) => { saveMutation.reset(); setDrawer({ mode: 'edit', customer }); };
  const openInactivate = (customer: Customer) => { inactivateMutation.reset(); setConfirmCustomer(customer); };
  const lastPage = Math.max(0, Math.ceil((list.data?.total ?? 0) / PAGE_SIZE) - 1);
  const currentPage = searchRequest?.page ?? 0;

  function searchCustomers(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (scope.kind === 'none') return;
    setSearchRequest({ term: inputSearch.trim(), status: selectedStatus, page: 0, serial: ++searchSequence.current });
  }

  function changeStatus(status: CustomerStatus) {
    if (status === selectedStatus) return;
    setSelectedStatus(status);
    setSearchRequest(current => current && ({ ...current, status, page: 0, serial: ++searchSequence.current }));
  }

  function changeCompany(next: CompanySelection) {
    companyFilter.setSelection(next);
    setToast(null);
  }

  return <WorkspaceLayout user={user} companies={companies.data} operationCompanyId={drawerCompanyId || confirmCustomer?.companyId} supportCompanyId={scope.kind === 'single' ? scope.companyId : undefined} onLogout={() => logout.mutate()} loggingOut={logout.isPending}>
    <main id="workspace-main" className="client-workspace__main" tabIndex={-1}>
      {companyFilter.announcement && <p role="status">{companyFilter.announcement}</p>}
      {companies.isError && <div className="notice notice--error" role="alert"><AlertCircle size={18} /> Não foi possível carregar as empresas. <button onClick={() => companies.refetch()}>Tentar novamente</button></div>}
      {companies.data?.length === 0 && <div className="empty-panel"><Building2 size={28} /><h2>Nenhuma empresa disponível</h2><p>Seu usuário ainda não possui vínculo ativo com uma empresa.</p></div>}

      {<section className="client-panel" aria-labelledby="client-panel-title">
        <div className="client-panel__title"><h1 id="client-panel-title">Clientes/Fornecedores</h1></div>
        <div className="client-panel__rule" />
        <form className="client-search catalog-search" onSubmit={searchCustomers} role="search">
          <CompanyFilter className="catalog-search__company field" companies={eligible ?? []} value={companyFilter.filterSelection} onChange={changeCompany} />
          <input aria-label="Buscar clientes" value={inputSearch} onChange={(event) => setInputSearch(event.target.value)} placeholder="Pesquise por nome, CPF/CNPJ ou telefone" />
          <button type="submit" aria-label="Pesquisar clientes" title="Pesquisar clientes"><Search size={18} strokeWidth={2.4} /></button>
        </form>
        <div className="client-panel__actions">
          <div className="client-status-tabs" role="group" aria-label="Situação dos clientes">
            <button type="button" className={selectedStatus === 'ACTIVE' ? 'is-selected' : ''} aria-pressed={selectedStatus === 'ACTIVE'} onClick={() => changeStatus('ACTIVE')}>Ativos</button>
            <button type="button" className={selectedStatus === 'INACTIVE' ? 'is-selected' : ''} aria-pressed={selectedStatus === 'INACTIVE'} onClick={() => changeStatus('INACTIVE')}>Inativos</button>
          </div>
          {canCreate && <button type="button" className="client-new-button" aria-label="Novo cliente" onClick={openCreate}><Plus size={16} /> Novo</button>}
        </div>

        {searchRequest && searchRequest.status === selectedStatus && <div className="client-results" aria-live="polite">
          {companyFilter.revalidationBlocked ? <div className="empty-panel" role="alert">Não foi possível validar o acesso das empresas. <button type="button" onClick={companyFilter.retryScope}>Tentar novamente</button></div> : list.isPending ? <div className="table-loading" aria-label="Carregando clientes"><div /><div /><div /></div> : list.isError ? <div className="empty-panel" role="alert"><AlertCircle size={28} /><h2>Não foi possível carregar os clientes</h2><p>{list.error instanceof ApiError ? list.error.message : 'Tente novamente pela lupa.'}</p><button type="button" onClick={() => list.refetch()}>Tentar novamente</button></div> : <>
            <div className="client-results__heading"><h2>Resultados da pesquisa</h2><span>{list.data.total} {list.data.total === 1 ? 'cliente' : 'clientes'}</span></div>
            {!list.data.items.length ? <div className="client-results__empty"><Search size={23} /><p>{list.data.total ? 'Nenhum cliente nesta página.' : `Nenhum cliente ${selectedStatus === 'INACTIVE' ? 'inativo' : 'ativo'} encontrado.`}</p><span>{list.data.total ? 'Volte à página anterior ou faça uma nova pesquisa.' : searchRequest.term ? 'Experimente outro nome, documento ou telefone.' : selectedStatus === 'INACTIVE' ? 'Os clientes inativados aparecerão aqui.' : 'Cadastre um cliente pelo botão Novo cliente.'}</span></div> : <>
              <div className="table-scroll"><table className="customers-table"><thead><tr><th>CLIENTE</th><th>DOCUMENTO</th><th>CONTATO</th><th>SITUAÇÃO</th><th className="align-right">AÇÕES</th></tr></thead><tbody>{list.data.items.map((customer) => <tr className={`list-item-open${readOnly.has(customer.companyId) ? ' is-readonly' : ''}`} key={customer.id} onClick={openListItem}><td><div className="customer-cell"><div><CustomerName customer={customer} /><span>{customer.isSupplier ? 'Fornecedor' : 'Cliente'}</span></div></div></td><td className="mono-cell">{customer.taxId ? formatTaxId(customer.taxId, customer.kind) : <span className="muted-text">Não informado</span>}</td><td><div className="contact-cell"><span>{customer.email || <span className="muted-text">Sem e-mail</span>}</span>{customer.phone && <small>{formatPhone(customer.phone)}</small>}</div></td><td><span className={`status-pill ${customer.status === 'ACTIVE' ? 'status-pill--active' : 'status-pill--inactive'}`}>{customer.status === 'ACTIVE' ? 'Ativo' : 'Inativo'}</span></td><td><div className="row-actions">{can(customer).proposal && customer.status === 'ACTIVE' && <button type="button" className="table-action" onClick={() => navigate(`/propostas?cliente=${customer.id}&empresa=${customer.companyId}`)} title={`Criar proposta para ${customer.name}`} aria-label={`Criar proposta para ${customer.name}`}><FileText size={16} /></button>}{can(customer).edit && <button type="button" className="table-action" data-row-open aria-haspopup="dialog" onClick={() => openEdit(customer)} title={`Editar ${customer.name}`} aria-label={`Editar ${customer.name}`}><Pencil size={16} /></button>}{can(customer).deactivate && (customer.status === 'ACTIVE' ? <button type="button" className="table-action table-action--danger" onClick={() => openInactivate(customer)} title={`Inativar ${customer.name}`} aria-label={`Inativar ${customer.name}`}><UserRoundX size={17} /></button> : <button type="button" className="table-action" onClick={() => reactivateMutation.mutate({ item: customer, context: view.current })} disabled={reactivateMutation.isPending} title={`Reativar ${customer.name}`} aria-label={`Reativar ${customer.name}`}><CircleCheck size={17} /></button>)}</div></td></tr>)}</tbody></table></div>
              <MobileCustomerList items={list.data.items} can={can} onEdit={openEdit} onInactivate={openInactivate} onReactivate={(customer) => reactivateMutation.mutate({ item: customer, context: view.current })} onProposal={(customer) => navigate(`/propostas?cliente=${customer.id}&empresa=${customer.companyId}`)} reactivating={reactivateMutation.isPending} />
            </>}
            {list.data.total > 0 && <div className="pagination"><span>{list.data.items.length ? <>Exibindo <strong>{currentPage * PAGE_SIZE + 1}–{Math.min((currentPage + 1) * PAGE_SIZE, list.data.total)}</strong> de <strong>{list.data.total}</strong></> : <>{list.data.total} {list.data.total === 1 ? 'cliente' : 'clientes'}</>}</span><div><button type="button" aria-label="Página anterior" disabled={currentPage === 0} onClick={() => setSearchRequest((current) => current && ({ ...current, page: current.page - 1 }))}><ChevronLeft size={17} /></button><span>Página {currentPage + 1} de {lastPage + 1}</span><button type="button" aria-label="Próxima página" disabled={currentPage >= lastPage} onClick={() => setSearchRequest((current) => current && ({ ...current, page: current.page + 1 }))}><ChevronRight size={17} /></button></div></div>}
          </>}
        </div>}
      </section>}
    </main>

    {drawer && <CustomerForm companyChoice={drawer.mode === 'create' ? { companies: liveDrawerChoices, value: drawer.companyId, visible: (companies.data?.length ?? 0) > 1, onChange: id => setDrawer(current => current?.mode === 'create' ? { ...current, companyId: id } : current) } : undefined} customer={drawer.mode === 'edit' ? drawer.customer : undefined} onClose={closeDrawer} saving={saveMutation.isPending} saveError={saveMutation.error} onSave={(input, selectedCompanyId) => saveMutation.mutateAsync({ input, context: view.current, operation: drawer, companyId: drawer.mode === 'edit' ? drawer.customer.companyId : selectedCompanyId ?? drawer.companyId, id: drawer.mode === 'edit' ? drawer.customer.id : undefined }).then(() => undefined)} />}

    {confirmCustomer && <div className="modal-backdrop" onKeyDown={event => { if (event.key === 'Escape' && !inactivateMutation.isPending) setConfirmCustomer(null); }}><div className="confirm-card" role="alertdialog" aria-modal="true" aria-labelledby="confirm-title" aria-describedby="confirm-description"><div className="confirm-card__icon"><UserRoundX size={24} /></div><h2 id="confirm-title">Inativar cliente?</h2><p id="confirm-description"><strong>{confirmCustomer.name}</strong> ficará marcado como inativo. O cadastro e o histórico serão preservados.</p>{inactivateMutation.isError && <div className="inline-error" role="alert">{inactivateMutation.error instanceof Error ? inactivateMutation.error.message : 'Não foi possível inativar.'}</div>}<div className="confirm-card__actions"><button className="button button--secondary" data-workspace-close autoFocus onClick={() => setConfirmCustomer(null)} disabled={inactivateMutation.isPending}>Cancelar</button><button className="button button--danger" onClick={() => inactivateMutation.mutate({ item: confirmCustomer, context: view.current })} disabled={inactivateMutation.isPending}>{inactivateMutation.isPending ? 'Inativando...' : 'Inativar cliente'}</button></div></div></div>}
    <ActionToast notice={toast && { id: toast.id, title: toast.title, message: toast.description, tone: toast.tone, duration: 5000 }} />
  </WorkspaceLayout>;
}
