import { useEffect, useRef, useState, type FormEvent, type MouseEvent } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useSearchParams } from 'react-router';
import { AlertCircle, ChevronLeft, ChevronRight, Copy, FileInput, Plus, Search } from 'lucide-react';
import { PERMISSION_DENIED_MESSAGE } from '@gestaonf/permissions';
import { api, type CrmForm, type CrmFormListItem, type CrmFormStatus, type User } from '../../../api/client';
import { confirmLeave } from '../../../components/leave-guard';
import { countAppliedFilters, FilterButton, FilterPanel, useFilterPanel } from '../../../components/FilterPanel';
import { WorkspaceLayout } from '../../../components/WorkspaceLayout';
import { usePermissions } from '../../permissions/usePermissions';
import { shortDateTime } from '../crm-utils';
import { FormBuilder } from './FormBuilder';

const PAGE_SIZE = 10;
const statusFilters = [
  { value: 'ALL', label: 'Todos' }, { value: 'ACTIVE', label: 'Ativos' }, { value: 'INACTIVE', label: 'Inativos' },
] as const;
const publicLink = (slug: string) => `${window.location.origin}/f/${slug}`;
const entryDate = (date: string | null) => date ? shortDateTime(date) : '—';
const opposite = (status: CrmFormStatus): CrmFormStatus => status === 'ACTIVE' ? 'INACTIVE' : 'ACTIVE';

type FormAction = { kind: 'status' | 'remove'; form: CrmFormListItem; companyId: string };
type Toast = { title: string; description?: string; error?: boolean };

function Status({ status }: { status: CrmFormStatus }) {
  return <span className={`status-pill ${status === 'ACTIVE' ? 'status-pill--active' : 'status-pill--inactive'}`}>{status === 'ACTIVE' ? 'Ativo' : 'Inativo'}</span>;
}

function FormActions({ form, companyId, canViewLeads, canEdit, canDelete, busy, onCopy, onStatus, onRemove }: {
  form: CrmFormListItem; companyId: string; canViewLeads: boolean; canEdit: boolean; canDelete: boolean; busy: boolean;
  onCopy: (slug: string) => void; onStatus: (form: CrmFormListItem) => void; onRemove: (form: CrmFormListItem) => void;
}) {
  return <div className="forms-list__actions" onClick={(event: MouseEvent) => event.stopPropagation()}>
    <button type="button" onClick={() => onCopy(form.slug)}><Copy size={14} aria-hidden="true" /> Copiar link</button>
    {canViewLeads && <Link to={`/crm?${new URLSearchParams({ formulario: form.id, empresa: companyId })}`}>Ver leads</Link>}
    {canEdit && <button type="button" disabled={busy} onClick={() => onStatus(form)}>{form.status === 'ACTIVE' ? 'Desativar' : 'Ativar'}</button>}
    {canDelete && <button type="button" disabled={busy} className="forms-list__delete" onClick={() => onRemove(form)}>Excluir</button>}
  </div>;
}

export function FormsPage({ user }: { user: User }) {
  const filterPanel = useFilterPanel();
  const queryClient = useQueryClient();
  const [params, setParams] = useSearchParams();
  const [selectedCompany, setSelectedCompany] = useState(() => sessionStorage.getItem('gestaonf.companyId') ?? '');
  const companies = useQuery({ queryKey: ['companies'], queryFn: api.companies });
  const companyId = companies.data?.some(({ id }) => id === selectedCompany) ? selectedCompany : companies.data?.[0]?.id ?? '';
  const access = usePermissions(companyId);
  const canList = Boolean(companyId) && access.can('forms.access');
  const editId = params.get('editar');
  const creating = !editId && params.get('novo') === '1';
  const [typedSearch, setTypedSearch] = useState('');
  const [search, setSearch] = useState('');
  const [status, setStatus] = useState<CrmFormStatus | 'ALL'>('ALL');
  const [page, setPage] = useState(0);
  const [toast, setToast] = useState<Toast | null>(null);
  const [confirmRemove, setConfirmRemove] = useState<CrmFormListItem | null>(null);
  const removeDialog = useRef<HTMLDialogElement>(null);
  const actionInFlight = useRef(false);

  useEffect(() => { if (companyId) sessionStorage.setItem('gestaonf.companyId', companyId); }, [companyId]);
  useEffect(() => {
    if (!toast) return;
    const timer = window.setTimeout(() => setToast(null), 6_000);
    return () => window.clearTimeout(timer);
  }, [toast]);
  useEffect(() => {
    const dialog = removeDialog.current;
    if (!dialog) return;
    if (confirmRemove && !dialog.open) dialog.showModal();
    if (!confirmRemove && dialog.open) dialog.close();
  }, [confirmRemove]);

  const list = useQuery({
    queryKey: ['crm-forms', companyId, search, status, page],
    enabled: canList && !creating && !editId,
    queryFn: () => api.crmForms(companyId, { search, status, page, limit: PAGE_SIZE }),
  });
  const detail = useQuery({
    queryKey: ['crm-form', companyId, editId], enabled: canList && Boolean(editId),
    queryFn: () => api.crmForm(companyId, editId ?? ''),
  });
  const logout = useMutation({ mutationFn: api.logout, onSuccess: () => {
    sessionStorage.removeItem('gestaonf.companyId'); queryClient.clear(); window.location.assign('/formularios');
  } });

  function refreshForms(target: string) {
    void queryClient.invalidateQueries({ queryKey: ['crm-forms', target] });
    void queryClient.invalidateQueries({ queryKey: ['crm-form-options', target] });
    void queryClient.invalidateQueries({ queryKey: ['crm', 'overview', 'form-options'] });
  }

  const action = useMutation({
    mutationFn: async ({ kind, form, companyId: target }: FormAction) => {
      if (kind === 'remove') { await api.deleteCrmForm(target, form.id, form.version); return; }
      return api.updateCrmForm(target, form.id, { status: opposite(form.status), expectedVersion: form.version });
    },
    onSuccess: (saved, command) => {
      if (saved) queryClient.setQueryData(['crm-form', command.companyId, saved.id], saved);
      else queryClient.removeQueries({ queryKey: ['crm-form', command.companyId, command.form.id], exact: true });
      refreshForms(command.companyId);
      if ((command.kind === 'remove' || status !== 'ALL') && list.data?.items.length === 1) setPage((current) => Math.max(0, current - 1));
      setConfirmRemove(null);
      setToast({ title: command.kind === 'remove' ? 'Formulário excluído' : saved?.status === 'ACTIVE' ? 'Formulário ativado' : 'Formulário desativado' });
    },
    onError: (error, command) => {
      if (command.kind === 'status') setToast({ title: 'Não foi possível alterar o formulário', description: error.message, error: true });
    },
    onSettled: () => { actionInFlight.current = false; },
  });

  function changeCompany(next: string) {
    if (next === companyId || actionInFlight.current || !confirmLeave()) return;
    setSelectedCompany(next);
    setParams({}, { replace: true });
    setTypedSearch(''); setSearch(''); setStatus('ALL'); setPage(0); setToast(null); setConfirmRemove(null);
  }

  function saveResult(saved: CrmForm, isNew: boolean) {
    queryClient.setQueryData(['crm-form', saved.companyId, saved.id], saved);
    refreshForms(saved.companyId);
    setToast({ title: isNew ? 'Formulário publicado' : 'Alterações salvas', description: isNew ? publicLink(saved.slug) : undefined });
    if (isNew) setParams({ editar: saved.id }, { replace: true });
  }

  async function copyLink(slug: string) {
    try {
      await navigator.clipboard.writeText(publicLink(slug));
      setToast({ title: 'Link copiado' });
    } catch {
      setToast({ title: 'Não foi possível copiar o link', description: publicLink(slug), error: true });
    }
  }

  function searchForms(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); setSearch(typedSearch.trim()); setPage(0);
  }
  function startAction(kind: FormAction['kind'], form: CrmFormListItem) {
    if (actionInFlight.current) return;
    actionInFlight.current = true;
    action.mutate({ kind, form, companyId });
  }
  function closeBuilder() { if (confirmLeave()) setParams({}, { replace: true }); }
  function openForm(id: string) { setParams({ editar: id }); }
  function askToRemove(form: CrmFormListItem) { action.reset(); setConfirmRemove(form); }

  const listData = list.data;
  const lastPage = Math.max(0, Math.ceil((listData?.total ?? 0) / PAGE_SIZE) - 1);
  const canCreate = access.can('forms.create');
  const rowActions = (form: CrmFormListItem) => <FormActions form={form} companyId={companyId} busy={action.isPending}
    canViewLeads={access.can('crm.access')} canEdit={access.can('forms.edit')} canDelete={access.can('forms.delete')}
    onCopy={(slug) => void copyLink(slug)} onStatus={(row) => startAction('status', row)} onRemove={askToRemove} />;

  return <WorkspaceLayout user={user} companies={companies.data} companyId={companyId} onCompanyChange={changeCompany}
    onLogout={() => { if (confirmLeave()) logout.mutate(); }} loggingOut={logout.isPending} className="forms-workspace">
    <main id="workspace-main" className="client-workspace__main" tabIndex={-1}>
      {canList && (creating || editId) ? (
        creating && !canCreate ? <div className="empty-panel" role="alert"><p>{PERMISSION_DENIED_MESSAGE}</p><button type="button" className="button button--secondary" onClick={closeBuilder}>Voltar</button></div>
          : editId && detail.isPending ? <div className="empty-panel" role="status">Carregando formulário…</div>
          : editId && (detail.isError || !detail.data) ? <div className="empty-panel" role="alert"><h1>Não foi possível carregar o formulário</h1><p>{detail.error?.message}</p>
            <button type="button" className="button button--secondary" onClick={closeBuilder}>Voltar</button></div>
          : <FormBuilder key={`${companyId}:${editId ?? 'novo'}`} companyId={companyId} form={editId ? detail.data : undefined}
            canSave={editId ? access.can('forms.edit') : canCreate} onSaved={saveResult} onClose={closeBuilder} onCopy={(slug) => void copyLink(slug)} />
      ) : canList && <section className="client-panel forms-list" aria-labelledby="forms-list-title">
        <div className="client-panel__title client-panel__title--filters">
          <h1 id="forms-list-title">Formulários</h1>
          <FilterButton control={filterPanel} count={countAppliedFilters({ search, status })} />
        <div className="client-panel__actions forms-list__toolbar">
          <div className="client-status-tabs" role="group" aria-label="Situação dos formulários">
            {statusFilters.map((filter) => <button type="button" key={filter.value} aria-pressed={status === filter.value}
              className={status === filter.value ? 'is-selected' : ''} onClick={() => { setStatus(filter.value); setPage(0); }}>{filter.label}</button>)}
          </div>
        </div>
        <div className="client-panel__rule" />
        <FilterPanel control={filterPanel}>
          <form className="client-search" onSubmit={searchForms} role="search">
            <input aria-label="Buscar formulários" placeholder="Pesquise por nome ou link" maxLength={200}
              value={typedSearch} onChange={(event) => setTypedSearch(event.target.value)} />
            <button type="submit" aria-label="Pesquisar formulários"><Search size={18} /></button>
          </form>
        </FilterPanel>
          {canCreate && <button type="button" className="client-new-button" onClick={() => setParams({ novo: '1' })}><Plus size={16} /> Criar formulário</button>}
        </div>
        <div className="client-results">
          {list.isPending ? <div className="table-loading" aria-label="Carregando formulários" role="status"><div /><div /><div /></div>
            : list.isError ? <div className="empty-panel" role="alert"><AlertCircle size={28} /><h2>Não foi possível carregar os formulários</h2>
              <button type="button" className="button button--secondary" onClick={() => list.refetch()}>Tentar novamente</button></div>
            : listData && <>
              {!listData.items.length ? <div className="empty-panel">
                <span className="empty-panel__icon"><FileInput size={26} /></span>
                <h2>{search || status !== 'ALL' ? 'Nenhum formulário encontrado' : canCreate ? 'Crie seu primeiro formulário de captação' : 'Nenhum formulário cadastrado'}</h2>
              </div> : <>
                <div className="table-scroll forms-list__desktop"><table className="customers-table forms-list__table">
                  <thead><tr><th scope="col">FORMULÁRIO</th><th scope="col">LINK</th><th scope="col">SITUAÇÃO</th><th scope="col">LEADS</th>
                    <th scope="col">ÚLTIMA ENTRADA</th><th scope="col">ATUALIZADO EM</th><th scope="col">AÇÕES</th></tr></thead>
                  <tbody>{listData.items.map((form) => <tr key={form.id} onClick={() => openForm(form.id)}>
                    <td><button type="button" className="forms-list__name" onClick={(event) => { event.stopPropagation(); openForm(form.id); }}>{form.name}</button></td>
                    <td><span className="forms-list__slug" title={publicLink(form.slug)}>/f/{form.slug}</span></td><td><Status status={form.status} /></td>
                    <td>{form.entryCount}</td><td className="date-cell">{entryDate(form.lastEntryAt)}</td><td className="date-cell">{entryDate(form.updatedAt)}</td>
                    <td>{rowActions(form)}</td>
                  </tr>)}</tbody>
                </table></div>
                <div className="mobile-customer-list forms-list__mobile">{listData.items.map((form) => <article className="mobile-customer" key={form.id}>
                  <div className="mobile-customer__head"><div className="mobile-customer__identity"><button type="button" className="forms-list__name"
                    onClick={() => openForm(form.id)}>{form.name}</button><small>/f/{form.slug}</small></div><Status status={form.status} /></div>
                  <div className="mobile-customer__details"><div><span>LEADS</span><strong>{form.entryCount}</strong></div>
                    <div><span>ÚLTIMA ENTRADA</span><strong>{entryDate(form.lastEntryAt)}</strong></div>
                    <div><span>ATUALIZADO EM</span><strong>{entryDate(form.updatedAt)}</strong></div></div>
                  {rowActions(form)}
                </article>)}</div>
              </>}
              {listData.total > 0 && <div className="pagination">
                <span>{listData.total} {listData.total === 1 ? 'formulário' : 'formulários'}</span><div>
                  <button type="button" aria-label="Página anterior" disabled={page === 0} onClick={() => setPage((current) => current - 1)}><ChevronLeft size={17} /></button>
                  <span>Página {page + 1} de {lastPage + 1}</span>
                  <button type="button" aria-label="Próxima página" disabled={page >= lastPage} onClick={() => setPage((current) => current + 1)}><ChevronRight size={17} /></button>
                </div>
              </div>}
            </>}
        </div>
      </section>}
    </main>
    <dialog ref={removeDialog} className="confirm-card forms-dialog" aria-labelledby="forms-delete-title" onCancel={(event) => {
      event.preventDefault(); if (!actionInFlight.current) setConfirmRemove(null);
    }}>
      <h2 id="forms-delete-title">Excluir formulário?</h2>
      <p>O link deixará de funcionar. Os leads e as respostas continuam no CRM.</p>
      {action.error && <p className="public-form__error" role="alert">{action.error.message}</p>}
      <div className="confirm-card__actions">
        <button type="button" className="button button--secondary" disabled={action.isPending} onClick={() => setConfirmRemove(null)}>Cancelar</button>
        <button type="button" className="button button--danger" disabled={action.isPending || !confirmRemove} onClick={() => {
          if (confirmRemove) startAction('remove', confirmRemove);
        }}>{action.isPending ? 'Excluindo…' : 'Excluir formulário'}</button>
      </div>
    </dialog>
    {toast && <div className={`action-toast${toast.error ? ' action-toast--error' : ''}`} role={toast.error ? 'alert' : 'status'}>
      <div className="action-toast__body"><strong>{toast.title}</strong>{toast.description && <span>{toast.description}</span>}</div>
    </div>}
  </WorkspaceLayout>;
}
