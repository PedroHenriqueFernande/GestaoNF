import { useEffect, useRef, useState, type FormEvent, type MouseEvent } from 'react';
import { useReadOnlyCompanyIds } from '../../billing/useReadOnlyCompanyIds';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useSearchParams } from 'react-router';
import { AlertCircle, ChevronLeft, ChevronRight, Copy, FileInput, Plus, Search } from 'lucide-react';
import { PERMISSION_DENIED_MESSAGE } from '@gestaonf/permissions';
import { api, ApiError, type Company, type CrmForm, type CrmFormListItem, type CrmFormStatus, type User } from '../../../api/client';
import { confirmLeave } from '../../../components/leave-guard';
import { WorkspaceLayout } from '../../../components/WorkspaceLayout';
import { ActionToast } from '../../../components/ActionToast';
import { companiesWithPermissions, permissionView } from '../../permissions/usePermissions';
import { CompanyFilter } from '../../../components/CompanyFilter';
import { possibleCreationCompanies, useCompanyFilter, type CompanySelection } from '../../../components/company-filter';
import { shortDateTime } from '../crm-utils';
import { FormBuilder } from './FormBuilder';

const PAGE_SIZE = 10;
const statusFilters = [
  { value: 'ALL', label: 'Todos' }, { value: 'ACTIVE', label: 'Ativos' }, { value: 'INACTIVE', label: 'Inativos' },
] as const;
const publicLink = (slug: string) => `${window.location.origin}/f/${slug}`;
const entryDate = (date: string | null) => date ? shortDateTime(date) : '—';
const opposite = (status: CrmFormStatus): CrmFormStatus => status === 'ACTIVE' ? 'INACTIVE' : 'ACTIVE';

type FormListContext = { key: string; page: number };
type FormAction = { kind: 'status' | 'remove'; form: CrmFormListItem; companyId: string; listContext: FormListContext; adjustPage: boolean };
type Editor = { kind: 'new'; companyId: string } | { kind: 'edit'; companyId: string; id: string } | { kind: 'choose'; options: Company[] } | { kind: 'error'; message: string };
const UUID = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;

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
  const queryClient = useQueryClient();
  const [params, setParams] = useSearchParams();
  const companies = useQuery({ queryKey: ['companies'], queryFn: api.companies });
  const readOnly = useReadOnlyCompanyIds();
  const eligible = companies.data && companiesWithPermissions(companies.data, ['forms.access']);
  const companyFilter = useCompanyFilter(user.id, 'forms', eligible, 'consolidated');
  const { scope } = companyFilter;
  const companyId = scope.kind === 'single' ? scope.companyId : '';
  const scopeKey = scope.kind === 'none' ? 'none' : scope.key;
  const canList = scope.kind !== 'none';
  const creationChoices = possibleCreationCompanies(companies.data ?? [], scope, ['forms.access', 'forms.create']);
  const canCreate = creationChoices.length > 0;
  const [editor, setEditor] = useState<Editor | null>(null);
  const handledRequest = useRef<string | undefined>(undefined);
  const requestingEditor = params.has('editar') || params.has('novo');
  const editorCompanyId = editor?.kind === 'edit' || editor?.kind === 'new' ? editor.companyId : '';
  const editorAccess = permissionView(companies.data, editorCompanyId);
  useEffect(() => {
    if (!companies.data) return;
    const request = params.toString();
    if (handledRequest.current === request) return;
    handledRequest.current = request;
    const id = params.get('editar'), creating = params.get('novo') === '1', explicit = params.get('empresa');
    if ((params.has('editar') && (!id || !UUID.test(id) || params.has('novo'))) || (params.has('novo') && !creating)) {
      setEditor({ kind: 'error', message: 'A intenção de abrir este formulário está inválida. Volte para a lista e tente novamente.' });
      return;
    }
    if (!id && !creating) { setEditor(null); return; }
    const target = explicit ?? (scope.kind === 'single' ? scope.companyId : '');
    const targetAccess = permissionView(companies.data, target);
    if (id) {
      if (UUID.test(id) && UUID.test(target) && targetAccess.can('forms.access')) setEditor({ kind: 'edit', id, companyId: target });
      else setEditor({ kind: 'error', message: 'O destino deste formulário está indisponível ou inválido.' });
    } else if (explicit !== null) {
      if (UUID.test(explicit) && targetAccess.can('forms.access') && targetAccess.can('forms.create')) setEditor({ kind: 'new', companyId: explicit });
      else setEditor({ kind: 'error', message: 'A empresa de destino está indisponível para criar formulários.' });
    } else if (creationChoices.length === 1) setEditor({ kind: 'new', companyId: creationChoices[0].id });
    else if (creationChoices.length > 1) setEditor({ kind: 'choose', options: creationChoices });
    else setEditor({ kind: 'error', message: PERMISSION_DENIED_MESSAGE });
  }, [params, companies.data, scopeKey]);
  const [typedSearch, setTypedSearch] = useState('');
  const [search, setSearch] = useState('');
  const [status, setStatus] = useState<CrmFormStatus | 'ALL'>('ALL');
  const [page, setPage] = useState(0);
  const [toast, setToast] = useState<Toast | null>(null);
  const [confirmRemove, setConfirmRemove] = useState<CrmFormListItem | null>(null);
  const removeDialog = useRef<HTMLDialogElement>(null);
  const actionInFlight = useRef(false);

  const [resolvedScopeKey, setResolvedScopeKey] = useState(scopeKey);
  if (resolvedScopeKey !== scopeKey) { setResolvedScopeKey(scopeKey); setPage(0); }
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
    queryKey: ['crm-forms', user.id, scopeKey, search, status, page],
    enabled: canList && !requestingEditor,
    queryFn: () => scope.kind === 'all' ? api.managedFormsOverview({ companies: 'all' }, { search, status, page, limit: PAGE_SIZE }) : api.crmForms(companyId, { search, status, page, limit: PAGE_SIZE }),
  });
  // O objeto muda a cada transição da consulta, inclusive se depois o usuário
  // voltar aos mesmos filtros. Uma resposta antiga não governa essa nova vista.
  const listRequestKey = JSON.stringify([user.id, scopeKey, search, status, page, params.toString()]);
  const currentListContext = useRef<FormListContext>({ key: listRequestKey, page });
  if (currentListContext.current.key !== listRequestKey) currentListContext.current = { key: listRequestKey, page };
  const detail = useQuery({
    queryKey: ['crm-form', user.id, editorCompanyId, editor?.kind === 'edit' ? editor.id : ''], enabled: editor?.kind === 'edit' && editorAccess.can('forms.access'),
    queryFn: async () => {
      if (editor?.kind !== 'edit') throw new Error('Destino de edição indisponível.');
      const saved = await api.crmForm(editor.companyId, editor.id);
      if (saved.id !== editor.id || saved.companyId !== editor.companyId) throw new Error('Formulário indisponível nesta empresa.');
      return saved;
    },
  });
  useEffect(() => { if (!list.isFetching && list.error instanceof ApiError && list.error.status === 403) companyFilter.revokeSelection(list.error); }, [list.error, list.isFetching, companyFilter.revokeSelection]);
  const logout = useMutation({ mutationFn: api.logout, onSuccess: () => {
    queryClient.clear(); window.location.assign('/formularios');
  } });

  function refreshForms(_target: string) {
    void queryClient.invalidateQueries({ queryKey: ['crm-forms'] });
    void queryClient.invalidateQueries({ queryKey: ['crm-form-options'] });
    void queryClient.invalidateQueries({ queryKey: ['crm', 'overview', 'form-options'] });
  }

  const action = useMutation({
    mutationFn: async ({ kind, form, companyId: target }: FormAction) => {
      const access = permissionView(companies.data, target);
      if (!access.can('forms.access') || !access.can(kind === 'remove' ? 'forms.delete' : 'forms.edit')) throw new Error(PERMISSION_DENIED_MESSAGE);
      if (kind === 'remove') { await api.deleteCrmForm(target, form.id, form.version); return; }
      return api.updateCrmForm(target, form.id, { status: opposite(form.status), expectedVersion: form.version });
    },
    onSuccess: (saved, command) => {
      if (saved) queryClient.setQueryData(['crm-form', user.id, command.companyId, saved.id], saved);
      else queryClient.removeQueries({ queryKey: ['crm-form', user.id, command.companyId, command.form.id], exact: true });
      refreshForms(command.companyId);
      if (command.listContext === currentListContext.current) {
        if (command.adjustPage) setPage(Math.max(0, command.listContext.page - 1));
        setToast({ title: command.kind === 'remove' ? 'Formulário excluído' : saved?.status === 'ACTIVE' ? 'Formulário ativado' : 'Formulário desativado' });
      }
      setConfirmRemove(current => current?.id === command.form.id && current.companyId === command.companyId ? null : current);
    },
    onError: (error, command) => {
      if (command.kind === 'status' && command.listContext === currentListContext.current) setToast({ title: 'Não foi possível alterar o formulário', description: error.message, error: true });
    },
    onSettled: () => { actionInFlight.current = false; },
  });

  function changeCompany(next: CompanySelection) {
    if (actionInFlight.current || !confirmLeave()) return;
    companyFilter.setSelection(next);
    setPage(0); setToast(null);
  }

  function saveResult(saved: CrmForm, isNew: boolean) {
    queryClient.setQueryData(['crm-form', user.id, saved.companyId, saved.id], saved);
    refreshForms(saved.companyId);
    setToast({ title: isNew ? 'Formulário publicado' : 'Alterações salvas', description: isNew ? publicLink(saved.slug) : undefined });
    if (isNew) setParams({ editar: saved.id, empresa: saved.companyId }, { replace: true });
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
    action.mutate({ kind, form, companyId: form.companyId, listContext: currentListContext.current,
      adjustPage: (kind === 'remove' || status !== 'ALL') && list.data?.items.length === 1 });
  }
  function closeBuilder() { if (confirmLeave()) setParams({}, { replace: true }); }
  function openForm(form: CrmFormListItem) { setParams({ editar: form.id, empresa: form.companyId }); }
  function askToRemove(form: CrmFormListItem) { action.reset(); setConfirmRemove(form); }

  const listData = list.data;
  const lastPage = Math.max(0, Math.ceil((listData?.total ?? 0) / PAGE_SIZE) - 1);
  const rowActions = (form: CrmFormListItem) => <FormActions form={form} companyId={form.companyId} busy={action.isPending}
    canViewLeads={permissionView(companies.data, form.companyId).can('crm.access')} canEdit={permissionView(companies.data, form.companyId).can('forms.edit')} canDelete={permissionView(companies.data, form.companyId).can('forms.delete')}
    onCopy={(slug) => void copyLink(slug)} onStatus={(row) => startAction('status', row)} onRemove={askToRemove} />;

  return <WorkspaceLayout user={user} companies={companies.data} operationCompanyId={editorCompanyId || confirmRemove?.companyId}
    supportCompanyId={scope.kind === 'single' ? scope.companyId : undefined} onLogout={() => { if (confirmLeave()) logout.mutate(); }} loggingOut={logout.isPending} className="forms-workspace">
    <main id="workspace-main" className="client-workspace__main" tabIndex={-1}>
      {companyFilter.announcement && <p role="status">{companyFilter.announcement}</p>}
      {editor?.kind === 'error' ? <div className="empty-panel" role="alert"><p>{editor.message}</p><button type="button" className="button button--secondary" data-workspace-close onClick={closeBuilder}>Voltar</button></div>
        : editor?.kind === 'choose' ? <section className="empty-panel" aria-label="Empresa do novo formulário"><h1>Novo formulário</h1>
          <CompanyFilter className="field" mode="creation" label="Cadastrar na empresa" companies={editor.options} value="" onChange={(id) => setParams({ novo: '1', empresa: id })} />
          <button type="button" className="button button--secondary" data-workspace-close onClick={closeBuilder}>Voltar</button></section>
        : editor?.kind === 'new' || editor?.kind === 'edit' ? (
          editor.kind === 'edit' && detail.isPending ? <div className="empty-panel" role="status">Carregando formulário…<button type="button" data-workspace-close onClick={closeBuilder}>Voltar</button></div>
            : editor.kind === 'edit' && (detail.isError || !detail.data) ? <div className="empty-panel" role="alert"><h1>Não foi possível carregar o formulário</h1><p>{detail.error?.message}</p><button type="button" className="button button--secondary" data-workspace-close onClick={closeBuilder}>Voltar</button></div>
            : <FormBuilder key={`${editor.companyId}:${editor.kind === 'edit' ? editor.id : 'novo'}`} companyId={editor.companyId} form={editor.kind === 'edit' ? detail.data : undefined}
              canSave={editorAccess.can('forms.access') && editorAccess.can(editor.kind === 'edit' ? 'forms.edit' : 'forms.create')} onSaved={saveResult} onClose={closeBuilder} onCopy={(slug) => void copyLink(slug)} />
        ) : requestingEditor ? <p role="status">Carregando destino…</p> : <section className="client-panel forms-list" aria-labelledby="forms-list-title">
        <div className="client-panel__title"><h1 id="forms-list-title">Formulários</h1></div>
        <div className="client-panel__rule" />
        <form className="client-search forms-search" onSubmit={searchForms} role="search">
          <CompanyFilter className="forms-search__company field" companies={eligible ?? []} value={companyFilter.filterSelection} onChange={changeCompany} />
          <input aria-label="Buscar formulários" placeholder="Pesquise por nome ou link" maxLength={200}
            value={typedSearch} onChange={(event) => setTypedSearch(event.target.value)} />
          <button type="submit" aria-label="Pesquisar formulários"><Search size={18} /></button>
        </form>
        <div className="client-panel__actions forms-list__toolbar">
          <div className="client-status-tabs" role="group" aria-label="Situação dos formulários">
            {statusFilters.map((filter) => <button type="button" key={filter.value} aria-pressed={status === filter.value}
              className={status === filter.value ? 'is-selected' : ''} onClick={() => { setStatus(filter.value); setPage(0); }}>{filter.label}</button>)}
          </div>
          {canCreate && <button type="button" className="client-new-button" onClick={() => setParams({ novo: '1' })}><Plus size={16} /> Criar formulário</button>}
        </div>
        <div className="client-results">
          {companyFilter.revalidationBlocked ? <div className="empty-panel" role="alert">Não foi possível validar o acesso das empresas. <button type="button" className="button button--secondary" onClick={companyFilter.retryScope}>Tentar novamente</button></div> : list.isPending ? <div className="table-loading" aria-label="Carregando formulários" role="status"><div /><div /><div /></div>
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
                  <tbody>{listData.items.map((form) => <tr key={form.id} className={readOnly.has(form.companyId) ? 'is-readonly' : undefined} onClick={() => openForm(form)}>
                    <td>{scope.kind === 'all' && <small className="forms-list__company">{companies.data?.find(company => company.id === form.companyId)?.tradeName}</small>}<button type="button" className="forms-list__name" onClick={(event) => { event.stopPropagation(); openForm(form); }}>{form.name}</button></td>
                    <td><span className="forms-list__slug" title={publicLink(form.slug)}>/f/{form.slug}</span></td><td><Status status={form.status} /></td>
                    <td>{form.entryCount}</td><td className="date-cell">{entryDate(form.lastEntryAt)}</td><td className="date-cell">{entryDate(form.updatedAt)}</td>
                    <td>{rowActions(form)}</td>
                  </tr>)}</tbody>
                </table></div>
                <div className="mobile-customer-list forms-list__mobile">{listData.items.map((form) => <article className={`mobile-customer${readOnly.has(form.companyId) ? ' is-readonly' : ''}`} key={form.id}>
                  <div className="mobile-customer__head"><div className="mobile-customer__identity"><button type="button" className="forms-list__name"
                    onClick={() => openForm(form)}>{form.name}</button><small>{scope.kind === 'all' && `${companies.data?.find(company => company.id === form.companyId)?.tradeName} · `}/f/{form.slug}</small></div><Status status={form.status} /></div>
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
        <button type="button" className="button button--secondary" disabled={action.isPending} data-workspace-close onClick={() => setConfirmRemove(null)}>Cancelar</button>
        <button type="button" className="button button--danger" disabled={action.isPending || !confirmRemove} onClick={() => {
          if (confirmRemove) startAction('remove', confirmRemove);
        }}>{action.isPending ? 'Excluindo…' : 'Excluir formulário'}</button>
      </div>
    </dialog>
    <ActionToast notice={toast ? { title: toast.title, message: toast.description, tone: toast.error ? 'error' : 'success', duration: 6000 } : null} />
  </WorkspaceLayout>;
}
