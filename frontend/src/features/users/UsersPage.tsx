import { useEffect, useMemo, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useSearchParams } from 'react-router';
import { AlertCircle, Check, ChevronLeft, ChevronRight, CircleX, Eye, Pencil, Plus, RefreshCw, Search, ShieldCheck, X } from 'lucide-react';
import { api, type Account, type Company, type ManagedInvitation, type ManagedUser, type User } from '../../api/client';
import { WorkspaceLayout } from '../../components/WorkspaceLayout';
import { openListItem } from '../../utils/open-list-item';
import { companyRoleLabel } from '../../utils/format';
import { canEditUserAccess, userCompanyNames, UserAccessModal, type AccessTarget } from './UserAccessModal';
import './users.css';

const PAGE_SIZE = 25;
const UUID = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const newKey = () => crypto.randomUUID();
const formatDate = (value: string) => new Intl.DateTimeFormat('pt-BR', { dateStyle: 'short', timeStyle: 'short' }).format(new Date(value));
const statusLabel: Record<string, string> = { OWNER: 'Titular da conta', ACTIVE: 'Ativo', INACTIVE: 'Sem acesso', PENDING: 'Convite pendente', REVOKED: 'Cancelado', EXPIRED: 'Expirado' };
const deliveryLabel: Record<string, string> = { QUEUED: 'E-mail na fila', SENDING: 'Enviando e-mail', SENT: 'E-mail enviado', FAILED: 'Falha no envio', CANCELED: 'Envio cancelado' };

function UserStatus({ item }: { item: ManagedUser }) {
  const tone = item.status === 'OWNER' || item.status === 'ACTIVE' ? 'active' : item.status === 'PENDING' ? 'pending' : 'inactive';
  return <span className={`status-pill status-pill--${tone}`}>{statusLabel[item.status]}</span>;
}

function UserDetails({ item }: { item: ManagedUser }) {
  return <>
    <strong title={item.name}>{item.name}</strong>
    <small title={item.email}>{item.email}</small>
    {(item.type === 'INVITATION' || !item.accountOwner) && <small>{companyRoleLabel(item.roleLabel)}</small>}
  </>;
}

function UserCompanies({ item }: { item: ManagedUser }) {
  const names = userCompanyNames(item);
  return names.length ? <span className="users-companies">{names.join(', ')}</span> : <span className="muted-text">Nenhuma empresa</span>;
}

function InvitationDetails({ item }: { item: ManagedUser }) {
  if (item.type !== 'INVITATION' || item.status !== 'PENDING') return null;
  return <small className="users-invitation-details">
    Até {formatDate(item.expiresAt)}<br />
    {deliveryLabel[item.delivery?.sendStatus ?? ''] ?? 'Aguardando envio'}
  </small>;
}

type InvitationOperation = 'resend' | 'revoke';

function UserActions({ item, viewerId, busy, onOpen, onInviteAction }: {
  item: ManagedUser;
  viewerId: string;
  busy: boolean;
  onOpen: (item: ManagedUser) => void;
  onInviteAction: (item: ManagedInvitation, operation: InvitationOperation) => void;
}) {
  const editable = canEditUserAccess(item);
  const ownProfile = item.type === 'MEMBER' && item.id === viewerId;
  const label = editable ? 'Editar acesso' : ownProfile ? 'Editar usuário' : 'Ver detalhes';

  return <div className="row-actions mobile-customer__actions users-actions">
    <button type="button" className="table-action" data-row-open aria-haspopup="dialog" aria-label={`${label} de ${item.name}`} title={label} disabled={item.type === 'INVITATION' && editable && busy} onClick={() => onOpen(item)}>
      {editable || ownProfile ? <Pencil size={16} /> : <Eye size={16} />}<span>{label}</span>
    </button>
    {item.type === 'INVITATION' && editable && <>
      <button type="button" className="table-action" aria-label={`Reenviar convite para ${item.name}`} title="Reenviar convite" disabled={busy} onClick={() => onInviteAction(item, 'resend')}>
        <RefreshCw size={16} /><span>Reenviar</span>
      </button>
      <button type="button" className="table-action table-action--danger" aria-label={`Cancelar convite de ${item.name}`} title="Cancelar convite" disabled={busy} onClick={() => onInviteAction(item, 'revoke')}>
        <CircleX size={17} /><span>Cancelar</span>
      </button>
    </>}
  </div>;
}

/** Contratações que o usuário administra: titular da empresa e confirmada em /accounts. Ser convidado em outra empresa não conta. */
function managedAccounts(companies: readonly Company[], accounts: readonly Account[]) {
  const owned = [...new Set(companies.filter(company => company.accountOwner).map(company => company.accountId))];
  return owned.flatMap(id => accounts.filter(account => account.id === id));
}

export function UsersPage({ user }: { user: User }) {
  const client = useQueryClient();
  const [params] = useSearchParams();
  const companies = useQuery({ queryKey: ['companies'], queryFn: api.companies });
  const ownsAny = !!companies.data?.some(company => company.accountOwner);
  const accounts = useQuery({ queryKey: ['accounts', user.id], queryFn: api.accounts, enabled: ownsAny });
  const managed = useMemo(() => companies.data && accounts.data ? managedAccounts(companies.data, accounts.data) : undefined, [companies.data, accounts.data]);
  const requested = params.get('contratacao');
  const requestedAccount = requested === null ? undefined : managed?.find(account => UUID.test(requested) && account.id === requested.toLowerCase());
  // Uma contratação só abre sozinha quando é a única; havendo várias, a pessoa escolhe e o parâmetro é sempre validado.
  const selected = requested !== null ? requestedAccount : managed?.length === 1 ? managed[0] : undefined;
  const unavailable = requested !== null && !!managed && !requestedAccount;
  const logout = useMutation({ mutationFn: api.logout, onSuccess: () => { client.clear(); window.location.assign('/Clientes'); } });
  const loading = companies.isPending || (ownsAny && accounts.isPending);

  return <WorkspaceLayout user={user} companies={companies.data} onLogout={() => logout.mutate()} loggingOut={logout.isPending}>
    <main id="workspace-main" className="client-workspace__main" tabIndex={-1}>
      <section className="client-panel" aria-labelledby="users-panel-title">
        <div className="client-panel__title"><h1 id="users-panel-title">Usuários</h1></div>
        <div className="client-panel__rule" />
        {companies.isError || accounts.isError ? <div className="empty-panel" role="alert">
          <AlertCircle size={28} /><h2>Não foi possível carregar as contratações</h2>
          <button className="button button--secondary" type="button" onClick={() => { void companies.refetch(); if (ownsAny) void accounts.refetch(); }}>Tentar novamente</button>
        </div> : loading ? <div className="table-loading" aria-label="Carregando contratações"><div /><div /><div /></div>
          : !managed?.length ? <div className="empty-panel"><ShieldCheck size={28} /><h2>Você não administra nenhuma contratação</h2><p>A gestão de usuários está disponível para o titular da contratação.</p></div>
          : <>
            {unavailable && <div className="notice notice--error" role="alert"><AlertCircle size={16} /><span>Esta contratação não está disponível para você.</span></div>}
            {(managed.length > 1 || unavailable) && <nav className="users-accounts" aria-label="Contratações">
              {managed.map(account => <Link key={account.id} to={`?contratacao=${account.id}`} aria-current={account.id === selected?.id ? 'page' : undefined} className="users-accounts__item">
                <strong>{account.name}</strong>
                <small>{(companies.data ?? []).filter(company => company.accountId === account.id).map(company => company.tradeName).join(', ')}</small>
              </Link>)}
            </nav>}
            {selected ? <AccountUsers key={selected.id} user={user} account={selected} />
              : <div className="empty-panel"><ShieldCheck size={28} /><h2>Escolha uma contratação</h2><p>Cada contratação tem as próprias empresas, usuários e convites. Selecione uma para administrá-la.</p></div>}
          </>}
      </section>
    </main>
  </WorkspaceLayout>;
}

/** Tudo aqui pertence a uma contratação: a chave do componente a recria ao trocar de conta, sem herdar busca, página ou modal. */
function AccountUsers({ user, account }: { user: User; account: Account }) {
  const client = useQueryClient();
  const accountId = account.id;
  const [searchInput, setSearchInput] = useState('');
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(0);
  const [editor, setEditor] = useState<{ id: string; target: AccessTarget } | null>(null);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const actionKeys = useRef(new Map<string, string>());
  const searchRef = useRef<HTMLInputElement>(null);
  const focusSearch = useRef(false);
  const capacity = useQuery({ queryKey: ['user-capacity', user.id, accountId], queryFn: () => api.userCapacity(accountId) });
  const list = useQuery({ queryKey: ['managed-users', user.id, accountId, search, page], queryFn: () => api.managedUsers(accountId, search, page * PAGE_SIZE, PAGE_SIZE) });
  const refresh = async () => { await Promise.all([client.invalidateQueries({ queryKey: ['managed-users', user.id, accountId] }), client.invalidateQueries({ queryKey: ['user-capacity', user.id, accountId] })]); };
  const action = useMutation({
    mutationFn: ({ item, operation, key }: { item: ManagedInvitation; operation: InvitationOperation; key: string }) => operation === 'resend' ? api.resendInvitation(accountId, item.id, item.version, key) : api.revokeInvitation(accountId, item.id, item.version, key),
    onSuccess: async (_data, variables) => { actionKeys.current.delete(`${accountId}:${variables.item.id}:${variables.item.version}:${variables.operation}`); setError(''); setNotice(variables.operation === 'resend' ? 'Novo convite colocado na fila. O link anterior foi invalidado.' : 'Convite cancelado. As vagas foram liberadas.'); await refresh(); },
    onError: async (cause) => { setError(cause instanceof Error ? cause.message : 'Não foi possível concluir.'); await refresh(); },
  });
  useEffect(() => {
    if (!editor && focusSearch.current) {
      focusSearch.current = false;
      searchRef.current?.focus();
    }
  }, [editor]);
  const rows = capacity.data ?? [];
  const pending = list.data?.items.filter((item) => item.type === 'INVITATION' && item.status === 'PENDING').length ?? 0;
  const total = list.data?.total ?? 0;
  const pageCount = Math.max(1, Math.ceil(total / PAGE_SIZE));
  function searchUsers(event: FormEvent) { event.preventDefault(); setSearch(searchInput.trim()); setPage(0); }
  function openInvite() {
    // A navegação por contratação não escolhe empresa: a pessoa marca as empresas no formulário.
    setEditor({ id: 'novo', target: { kind: 'invite', defaultCompanyIds: [] } });
    setError('');
    setNotice('');
  }
  function openAccess(item: ManagedUser) {
    setError('');
    setNotice('');
    setEditor({ id: `${item.type}:${item.id}:${item.version}`, target: item.type === 'MEMBER' ? { kind: 'member', item } : { kind: 'invitation', item } });
  }
  function locateMember(email: string) {
    focusSearch.current = true;
    setSearchInput(email);
    setSearch(email);
    setPage(0);
    setEditor(null);
    void client.invalidateQueries({ queryKey: ['managed-users', user.id, accountId, email, 0] });
  }
  function invitationAction(item: ManagedInvitation, operation: InvitationOperation) {
    const command = `${accountId}:${item.id}:${item.version}:${operation}`;
    if (!actionKeys.current.has(command)) actionKeys.current.set(command, newKey());
    action.mutate({ item, operation, key: actionKeys.current.get(command)! });
  }
  const rowActions = { viewerId: user.id, busy: action.isPending, onOpen: openAccess, onInviteAction: invitationAction };

  return <>
    <form className="client-search" role="search" onSubmit={searchUsers}>
      <input ref={searchRef} value={searchInput} onChange={(event) => setSearchInput(event.target.value)} placeholder="Pesquise por nome ou e-mail" aria-label="Buscar usuários" />
      <button type="submit" aria-label="Pesquisar usuários" title="Pesquisar usuários"><Search size={18} strokeWidth={2.4} /></button>
    </form>
    <div className="client-panel__actions">
      <button type="button" className="client-new-button" onClick={() => void refresh()} aria-label="Atualizar lista"><RefreshCw size={15} /> Atualizar</button>
      <button type="button" className="client-new-button" disabled={account.status !== 'ACTIVE' || !rows.length} aria-label="Novo usuário" onClick={openInvite}><Plus size={16} /> Novo</button>
    </div>
    {notice && <div className="notice notice--success" role="status"><Check size={16} /><span>{notice}</span><button type="button" data-workspace-close onClick={() => setNotice('')} aria-label="Fechar aviso"><X size={15} /></button></div>}
    {error && !editor && <div className="notice notice--error" role="alert"><AlertCircle size={16} /><span>{error}</span><button type="button" data-workspace-close onClick={() => setError('')} aria-label="Fechar erro"><X size={15} /></button></div>}
    <div className="client-results" aria-live="polite">
      {list.isPending ? <div className="table-loading" aria-label="Carregando usuários"><div /><div /><div /></div> : list.isError ? <div className="empty-panel" role="alert">
        <AlertCircle size={28} /><h2>Não foi possível carregar os usuários</h2>
        <button className="button button--secondary" type="button" onClick={() => void refresh()}>Tentar novamente</button>
      </div> : <>
        <div className="client-results__heading">
          <h2>{search ? 'Resultados da pesquisa' : 'Pessoas e convites'}</h2>
          <span>{total} {total === 1 ? 'registro' : 'registros'}{pending > 0 && ` · ${pending} ${pending === 1 ? 'convite pendente' : 'convites pendentes'}${pageCount > 1 ? ' nesta página' : ''}`}</span>
        </div>
        {list.data.items.length === 0 ? <div className="client-results__empty">
          <Search size={23} />
          <p>{page > 0 ? 'Nenhum registro nesta página.' : 'Nenhum resultado'}</p>
          <span>{page > 0 ? 'Volte à página anterior ou faça uma nova pesquisa.' : search ? 'Experimente outro nome ou e-mail.' : 'Convide uma pessoa pelo botão Novo.'}</span>
        </div> : <>
          <div className="table-scroll">
            <table className="customers-table users-table">
              <thead><tr><th scope="col">PESSOA</th><th scope="col">EMPRESAS</th><th scope="col">SITUAÇÃO</th><th scope="col" className="align-right">AÇÕES</th></tr></thead>
              <tbody>{list.data.items.map((item) => <tr className="users-access-row" key={`${item.type}-${item.id}`} onClick={openListItem}>
                <td><div className="customer-cell"><div className="users-identity"><UserDetails item={item} /></div></div></td>
                <td><UserCompanies item={item} /></td>
                <td><UserStatus item={item} /><InvitationDetails item={item} /></td>
                <td><UserActions item={item} {...rowActions} /></td>
              </tr>)}</tbody>
            </table>
          </div>
          <div className="mobile-customer-list">
            {list.data.items.map((item) => <article className="mobile-customer users-access-row" key={`${item.type}-${item.id}`} onClick={openListItem}>
              <div className="mobile-customer__head"><div className="mobile-customer__identity"><UserDetails item={item} /></div><UserStatus item={item} /></div>
              <div className="mobile-customer__details users-mobile-details">
                <div><span>EMPRESAS</span><div><UserCompanies item={item} /></div></div>
                {item.type === 'INVITATION' && item.status === 'PENDING' && <div><span>CONVITE</span><InvitationDetails item={item} /></div>}
              </div>
              <UserActions item={item} {...rowActions} />
            </article>)}
          </div>
        </>}
        {(total > 0 || page > 0) && <div className="pagination">
          <span>{list.data.items.length > 0 ? <>Exibindo <strong>{page * PAGE_SIZE + 1}–{Math.min((page + 1) * PAGE_SIZE, total)}</strong> de <strong>{total}</strong></> : <>{total} {total === 1 ? 'registro' : 'registros'}</>}</span>
          <div>
            <button type="button" aria-label="Página anterior" disabled={page === 0} onClick={() => setPage((current) => Math.min(current - 1, pageCount - 1))}><ChevronLeft size={17} /></button>
            <span>Página {page + 1} de {pageCount}</span>
            <button type="button" aria-label="Próxima página" disabled={page + 1 >= pageCount} onClick={() => setPage((current) => current + 1)}><ChevronRight size={17} /></button>
          </div>
        </div>}
      </>}
    </div>
    {editor && <UserAccessModal key={editor.id} target={editor.target} accountId={accountId} viewer={user} rows={rows}
      onClose={() => setEditor(null)}
      onLocate={locateMember}
      onSaved={async (kind) => {
        setEditor(null);
        setError('');
        setNotice(kind === 'invite' ? 'Convite criado. O e-mail está na fila de envio.' : 'Alterações salvas.');
        if (kind === 'profile') await client.invalidateQueries({ queryKey: ['managed-users'] });
        else await refresh();
      }}
      onStale={async () => { setEditor(null); await Promise.all([refresh(), client.invalidateQueries({ queryKey: ['me'] })]); }} />}
  </>;
}
