import { useCallback, useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate, useSearchParams } from 'react-router';
import { AlertCircle, Building2, ChevronLeft, ChevronRight, CircleCheck, FileText, Pencil, Plus, Search, UserRoundX } from 'lucide-react';
import { canProposeFromCustomer } from '../crm/proposal-permissions';
import { usePermissions } from '../permissions/usePermissions';
import { api, ApiError, type Customer, type CustomerInput, type CustomerList, type User } from '../../api/client';
import { WorkspaceLayout } from '../../components/WorkspaceLayout';
import { openListItem } from '../../utils/open-list-item';
import { formatPhone, formatTaxId } from '../../utils/format';
import { CustomerForm } from './CustomerForm';
import { customerLookupKey } from './CustomerLookup';

type DrawerState = { mode: 'create' } | { mode: 'edit'; customer: Customer } | null;
type CustomerStatus = 'ACTIVE' | 'INACTIVE';
type SearchRequest = { companyId: string; term: string; status: CustomerStatus; page: number; serial: number };
type Toast = { id: number; title: string; description: string; tone: 'success' | 'error' };
const PAGE_SIZE = 10;

type CustomerActions = Readonly<{ edit: boolean; deactivate: boolean; proposal: boolean }>;

function CustomerName({ customer }: { customer: Customer }) {
  return <div className="customer-name">
    <strong title={customer.name}>{customer.name}</strong>
    {customer.isSupplier && <span className="customer-name__supplier">Fornecedor</span>}
  </div>;
}

function MobileCustomerList({ items, can, onEdit, onInactivate, onReactivate, onProposal, reactivating }: {
  items: Customer[];
  can: CustomerActions;
  onEdit: (customer: Customer) => void;
  onInactivate: (customer: Customer) => void;
  onReactivate: (customer: Customer) => void;
  onProposal: (customer: Customer) => void;
  reactivating: boolean;
}) {
  return <div className="mobile-customer-list">{items.map((customer) => <article className="mobile-customer list-item-open" key={customer.id} onClick={openListItem}>
    <div className="mobile-customer__head"><div className="mobile-customer__identity"><CustomerName customer={customer} /><small>{customer.kind === 'PJ' ? customer.tradeName || 'Pessoa jurídica' : customer.kind === 'PF' ? 'Pessoa física' : 'Tipo não identificado'}</small></div><span className={`status-pill ${customer.status === 'ACTIVE' ? 'status-pill--active' : 'status-pill--inactive'}`}>{customer.status === 'ACTIVE' ? 'Ativo' : 'Inativo'}</span></div>
    <div className="mobile-customer__details"><div><span>DOCUMENTO</span><strong>{customer.taxId ? formatTaxId(customer.taxId, customer.kind) : 'Não informado'}</strong></div><div><span>CONTATO</span><strong>{customer.email || customer.phone ? customer.email || formatPhone(customer.phone) : 'Não informado'}</strong></div></div>
    <div className="mobile-customer__actions">{can.proposal && customer.status === 'ACTIVE' && <button type="button" onClick={() => onProposal(customer)}><FileText size={15} /> Criar proposta</button>}{can.edit && <button type="button" data-row-open aria-haspopup="dialog" onClick={() => onEdit(customer)}><Pencil size={15} /> Editar</button>}{can.deactivate && (customer.status === 'ACTIVE' ? <button type="button" onClick={() => onInactivate(customer)}><UserRoundX size={15} /> Inativar</button> : <button type="button" onClick={() => onReactivate(customer)} disabled={reactivating}><CircleCheck size={15} /> Reativar</button>)}</div>
  </article>)}</div>;
}

export function CustomersPage({ user }: { user: User }) {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const searchSequence = useRef(0);
  const toastSequence = useRef(0);
  const [companyId, setCompanyId] = useState(() => sessionStorage.getItem('gestaonf.companyId') ?? '');
  const access = usePermissions(companyId);
  const canCreate = access.can('customers.create');
  const can: CustomerActions = { edit: access.can('customers.edit'), deactivate: access.can('customers.deactivate'), proposal: canProposeFromCustomer(access) };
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

  const companies = useQuery({ queryKey: ['companies'], queryFn: api.companies });
  useEffect(() => {
    if (!companies.data) return;
    if (!companies.data.some((company) => company.id === companyId)) setCompanyId(companies.data[0]?.id ?? '');
  }, [companies.data, companyId]);
  useEffect(() => { if (companyId) sessionStorage.setItem('gestaonf.companyId', companyId); }, [companyId]);

  const listKey = ['customers', companyId, searchRequest?.status, searchRequest?.term, searchRequest?.page, searchRequest?.serial] as const;
  const list = useQuery({
    queryKey: listKey,
    queryFn: () => api.customers(companyId, { search: searchRequest!.term, status: searchRequest!.status, page: searchRequest!.page, limit: PAGE_SIZE }),
    enabled: !!companyId && !!searchRequest && searchRequest.companyId === companyId && searchRequest.status === selectedStatus,
  });

  function updateVisibleCustomer(customer: Customer) {
    if (!searchRequest || searchRequest.companyId !== companyId) return;
    queryClient.setQueryData<CustomerList>(listKey, (previous) => previous && ({
      ...previous,
      total: previous.total - (previous.items.some((item) => item.id === customer.id) && customer.status !== searchRequest.status ? 1 : 0),
      items: previous.items.filter((item) => item.id !== customer.id || customer.status === searchRequest.status)
        .map((item) => item.id === customer.id ? customer : item),
    }));
  }

  const saveMutation = useMutation({
    mutationFn: ({ input, id }: { input: CustomerInput; id?: string }) => id ? api.updateCustomer(companyId, id, input) : api.createCustomer(companyId, input),
    onSuccess: (customer, variables) => {
      void queryClient.invalidateQueries({ queryKey: customerLookupKey(companyId) });
      showToast(variables.id ? 'Alterações salvas' : 'Cliente cadastrado', variables.id
        ? `As alterações de ${customer.name} foram salvas.`
        : `Cadastro de ${customer.name} concluído.`);
      setDrawer(null);
      if (variables.id) { updateVisibleCustomer(customer); return; }
      if (!searchRequest || searchRequest.companyId !== companyId || searchRequest.status !== 'ACTIVE' || searchRequest.page !== 0 || searchRequest.term) return;
      queryClient.setQueryData<CustomerList>(listKey, (previous) => previous && ({
        ...previous,
        total: previous.total + 1,
        items: [...previous.items, customer].sort((a, b) => a.name.localeCompare(b.name, 'pt-BR')).slice(0, PAGE_SIZE),
      }));
    },
  });
  const inactivateMutation = useMutation({
    mutationFn: (customer: Customer) => api.inactivateCustomer(companyId, customer.id),
    onSuccess: (_result, customer) => {
      void queryClient.invalidateQueries({ queryKey: customerLookupKey(companyId) });
      setConfirmCustomer(null);
      showToast('Cliente inativado', `${customer.name} foi movido para Inativos.`);
      updateVisibleCustomer({ ...customer, status: 'INACTIVE' });
    },
  });
  const reactivateMutation = useMutation({
    mutationFn: (customer: Customer) => api.updateCustomer(companyId, customer.id, { status: 'ACTIVE' }),
    onSuccess: (customer) => { void queryClient.invalidateQueries({ queryKey: customerLookupKey(companyId) }); showToast('Cliente reativado', `${customer.name} foi movido para Ativos.`); updateVisibleCustomer(customer); },
    onError: (error) => showToast('Não foi possível reativar', error instanceof Error ? error.message : 'Tente novamente.', 'error'),
  });
  const logout = useMutation({
    mutationFn: api.logout,
    onSuccess: () => { sessionStorage.removeItem('gestaonf.companyId'); queryClient.clear(); window.location.assign('/Clientes'); },
  });

  const closeDrawer = useCallback(() => { if (!saveMutation.isPending) setDrawer(null); }, [saveMutation.isPending]);
  const openCreate = () => { saveMutation.reset(); setDrawer({ mode: 'create' }); };
  useEffect(() => {
    if (params.get('novo') !== '1' || !companyId || !companies.data) return;
    if (!drawer && canCreate) { saveMutation.reset(); setDrawer({ mode: 'create' }); }
    setParams((previous) => { const next = new URLSearchParams(previous); next.delete('novo'); return next; }, { replace: true });
  }, [params, setParams, companyId, companies.data, drawer, saveMutation, canCreate]);
  const openEdit = (customer: Customer) => { saveMutation.reset(); setDrawer({ mode: 'edit', customer }); };
  const openInactivate = (customer: Customer) => { inactivateMutation.reset(); setConfirmCustomer(customer); };
  const lastPage = Math.max(0, Math.ceil((list.data?.total ?? 0) / PAGE_SIZE) - 1);
  const currentPage = searchRequest?.page ?? 0;

  function searchCustomers(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!companyId) return;
    setSearchRequest({ companyId, term: inputSearch.trim(), status: selectedStatus, page: 0, serial: ++searchSequence.current });
  }

  function changeStatus(status: CustomerStatus) {
    if (status === selectedStatus) return;
    setSelectedStatus(status);
    setSearchRequest(null);
  }

  function changeCompany(next: string) {
    setCompanyId(next);
    setSelectedStatus('ACTIVE');
    setSearchRequest(null);
    setInputSearch('');
    setDrawer(null);
    setConfirmCustomer(null);
    setToast(null);
  }

  return <WorkspaceLayout user={user} companies={companies.data} companyId={companyId} onCompanyChange={changeCompany} onLogout={() => logout.mutate()} loggingOut={logout.isPending}>
    <main id="workspace-main" className="client-workspace__main" tabIndex={-1}>
      {companies.isError && <div className="notice notice--error" role="alert"><AlertCircle size={18} /> Não foi possível carregar as empresas. <button onClick={() => companies.refetch()}>Tentar novamente</button></div>}
      {companies.data?.length === 0 && <div className="empty-panel"><Building2 size={28} /><h2>Nenhuma empresa disponível</h2><p>Seu usuário ainda não possui vínculo ativo com uma empresa.</p></div>}

      {!!companyId && <section className="client-panel" aria-labelledby="client-panel-title">
        <div className="client-panel__title"><h1 id="client-panel-title">Clientes/Fornecedores</h1></div>
        <div className="client-panel__rule" />
        <form className="client-search" onSubmit={searchCustomers} role="search">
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

        {searchRequest && searchRequest.companyId === companyId && searchRequest.status === selectedStatus && <div className="client-results" aria-live="polite">
          {list.isPending ? <div className="table-loading" aria-label="Carregando clientes"><div /><div /><div /></div> : list.isError ? <div className="empty-panel"><AlertCircle size={28} /><h2>Não foi possível carregar os clientes</h2><p>{list.error instanceof ApiError ? list.error.message : 'Tente novamente pela lupa.'}</p></div> : <>
            <div className="client-results__heading"><h2>Resultados da pesquisa</h2><span>{list.data.total} {list.data.total === 1 ? 'cliente' : 'clientes'}</span></div>
            {!list.data.items.length ? <div className="client-results__empty"><Search size={23} /><p>{list.data.total ? 'Nenhum cliente nesta página.' : `Nenhum cliente ${selectedStatus === 'INACTIVE' ? 'inativo' : 'ativo'} encontrado.`}</p><span>{list.data.total ? 'Volte à página anterior ou faça uma nova pesquisa.' : searchRequest.term ? 'Experimente outro nome, documento ou telefone.' : selectedStatus === 'INACTIVE' ? 'Os clientes inativados aparecerão aqui.' : 'Cadastre um cliente pelo botão Novo cliente.'}</span></div> : <>
              <div className="table-scroll"><table className="customers-table"><thead><tr><th>CLIENTE</th><th>DOCUMENTO</th><th>CONTATO</th><th>SITUAÇÃO</th><th className="align-right">AÇÕES</th></tr></thead><tbody>{list.data.items.map((customer) => <tr className="list-item-open" key={customer.id} onClick={openListItem}><td><div className="customer-cell"><div><CustomerName customer={customer} /><span>{customer.kind === 'PJ' ? customer.tradeName || 'Pessoa jurídica' : customer.kind === 'PF' ? 'Pessoa física' : 'Tipo não identificado'}</span></div></div></td><td className="mono-cell">{customer.taxId ? formatTaxId(customer.taxId, customer.kind) : <span className="muted-text">Não informado</span>}</td><td><div className="contact-cell"><span>{customer.email || <span className="muted-text">Sem e-mail</span>}</span>{customer.phone && <small>{formatPhone(customer.phone)}</small>}</div></td><td><span className={`status-pill ${customer.status === 'ACTIVE' ? 'status-pill--active' : 'status-pill--inactive'}`}>{customer.status === 'ACTIVE' ? 'Ativo' : 'Inativo'}</span></td><td><div className="row-actions">{can.proposal && customer.status === 'ACTIVE' && <button type="button" className="table-action" onClick={() => navigate(`/propostas?cliente=${customer.id}`)} title={`Criar proposta para ${customer.name}`} aria-label={`Criar proposta para ${customer.name}`}><FileText size={16} /></button>}{can.edit && <button type="button" className="table-action" data-row-open aria-haspopup="dialog" onClick={() => openEdit(customer)} title={`Editar ${customer.name}`} aria-label={`Editar ${customer.name}`}><Pencil size={16} /></button>}{can.deactivate && (customer.status === 'ACTIVE' ? <button type="button" className="table-action table-action--danger" onClick={() => openInactivate(customer)} title={`Inativar ${customer.name}`} aria-label={`Inativar ${customer.name}`}><UserRoundX size={17} /></button> : <button type="button" className="table-action" onClick={() => reactivateMutation.mutate(customer)} disabled={reactivateMutation.isPending} title={`Reativar ${customer.name}`} aria-label={`Reativar ${customer.name}`}><CircleCheck size={17} /></button>)}</div></td></tr>)}</tbody></table></div>
              <MobileCustomerList items={list.data.items} can={can} onEdit={openEdit} onInactivate={openInactivate} onReactivate={(customer) => reactivateMutation.mutate(customer)} onProposal={(customer) => navigate(`/propostas?cliente=${customer.id}`)} reactivating={reactivateMutation.isPending} />
            </>}
            {list.data.total > 0 && <div className="pagination"><span>{list.data.items.length ? <>Exibindo <strong>{currentPage * PAGE_SIZE + 1}–{Math.min((currentPage + 1) * PAGE_SIZE, list.data.total)}</strong> de <strong>{list.data.total}</strong></> : <>{list.data.total} {list.data.total === 1 ? 'cliente' : 'clientes'}</>}</span><div><button type="button" aria-label="Página anterior" disabled={currentPage === 0} onClick={() => setSearchRequest((current) => current && ({ ...current, page: current.page - 1 }))}><ChevronLeft size={17} /></button><span>Página {currentPage + 1} de {lastPage + 1}</span><button type="button" aria-label="Próxima página" disabled={currentPage >= lastPage} onClick={() => setSearchRequest((current) => current && ({ ...current, page: current.page + 1 }))}><ChevronRight size={17} /></button></div></div>}
          </>}
        </div>}
      </section>}
    </main>

    {drawer && <CustomerForm customer={drawer.mode === 'edit' ? drawer.customer : undefined} onClose={closeDrawer} saving={saveMutation.isPending} saveError={saveMutation.error} onSave={(input) => saveMutation.mutateAsync({ input, id: drawer.mode === 'edit' ? drawer.customer.id : undefined }).then(() => undefined)} />}

    {confirmCustomer && <div className="modal-backdrop"><div className="confirm-card" role="alertdialog" aria-modal="true" aria-labelledby="confirm-title" aria-describedby="confirm-description"><div className="confirm-card__icon"><UserRoundX size={24} /></div><h2 id="confirm-title">Inativar cliente?</h2><p id="confirm-description"><strong>{confirmCustomer.name}</strong> ficará marcado como inativo. O cadastro e o histórico serão preservados.</p>{inactivateMutation.isError && <div className="inline-error" role="alert">{inactivateMutation.error instanceof Error ? inactivateMutation.error.message : 'Não foi possível inativar.'}</div>}<div className="confirm-card__actions"><button className="button button--secondary" onClick={() => setConfirmCustomer(null)} disabled={inactivateMutation.isPending}>Cancelar</button><button className="button button--danger" onClick={() => inactivateMutation.mutate(confirmCustomer)} disabled={inactivateMutation.isPending}>{inactivateMutation.isPending ? 'Inativando...' : 'Inativar cliente'}</button></div></div></div>}
    {toast && <div key={toast.id} className={`action-toast action-toast--${toast.tone}`} role={toast.tone === 'error' ? 'alert' : 'status'}>
      <div className="action-toast__body"><strong>{toast.title}</strong><span>{toast.description}</span></div>
    </div>}
  </WorkspaceLayout>;
}
