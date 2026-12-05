import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type FormEvent } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { ROLE_LABELS, selectionSummary, sortByCatalog, type RoleLabel, type Selection } from '@gestaonf/permissions';
import { Check, ChevronDown, MailPlus, Save, X } from 'lucide-react';
import { api, ApiError, type ManagedInvitation, type ManagedMember, type ManagedUser, type User, type UserCapacity } from '../../api/client';
import { useDropdown } from '../../components/useDropdown';
import { companyRoleLabel } from '../../utils/format';
import { PermissionsDialog } from './PermissionsDialog';

export type AccessTarget =
  | { kind: 'invite'; defaultCompanyIds: string[] }
  | { kind: 'member'; item: ManagedMember }
  | { kind: 'invitation'; item: ManagedInvitation };

export function canEditUserAccess(item: ManagedUser) {
  return item.type === 'MEMBER' ? !item.accountOwner && item.status !== 'OWNER' : item.status === 'PENDING';
}

export function userCompanyNames(item: ManagedUser) {
  return item.type === 'MEMBER'
    ? item.companies.filter((company) => company.status === 'ACTIVE').map((company) => company.companyName)
    : item.companies.map((company) => company.tradeName);
}

type Draft = { name: string; email: string; companyIds: string[]; roleLabel: RoleLabel; permissions: Selection };
type SaveError = { message: string; code?: string; status?: number };

function initialDraft(target: AccessTarget, rows: UserCapacity[]): Draft {
  if (target.kind === 'invite') {
    // Com uma única empresa na contratação, o convite já sai com ela marcada.
    const companyIds = rows.length === 1 && selectable(rows[0]) ? [rows[0].companyId] : target.defaultCompanyIds;
    return { name: '', email: '', companyIds, roleLabel: 'COLLABORATOR', permissions: new Set() };
  }
  const companyIds = target.kind === 'member'
    ? target.item.companies.filter(company => company.status === 'ACTIVE').map(company => company.companyId)
    : target.item.companies.map(company => company.id);
  return { name: target.item.name, email: target.item.email, companyIds, roleLabel: target.item.roleLabel, permissions: new Set(target.item.permissions) };
}

const sameDraft = (a: Draft, b: Draft) => a.name === b.name && a.email === b.email && a.roleLabel === b.roleLabel
  && [...a.companyIds].sort().join() === [...b.companyIds].sort().join()
  && sortByCatalog(a.permissions).join() === sortByCatalog(b.permissions).join();

const conflictMessages: Record<string, string> = {
  VERSION_CONFLICT: 'Os dados mudaram enquanto você editava. Recarregue para ver o acesso atual.',
  IDEMPOTENCY_CONFLICT: 'O salvamento entrou em conflito com uma tentativa anterior. Recarregue os dados.',
  COMPANY_USER_LIMIT_REACHED: 'Uma das empresas selecionadas atingiu o limite de usuários.',
  INVITATION_ALREADY_PENDING: 'Já existe um convite pendente para este e-mail.',
  OWNER_PROTECTED: 'O titular da contratação já tem acesso a todas as empresas.',
};

function saveError(cause: unknown): SaveError {
  if (cause instanceof ApiError) {
    return { message: conflictMessages[cause.code ?? ''] ?? cause.message, status: cause.status, code: cause.code };
  }
  return { message: cause instanceof Error ? cause.message : 'Não foi possível salvar.' };
}

const selectable = (row: UserCapacity) => row.status === 'ACTIVE' && row.available > 0;

function CompanySelect({ rows, selected, onChange, existing = [] }: { rows: UserCapacity[]; selected: string[]; onChange: (next: string[]) => void; existing?: string[] }) {
  const dropdown = useDropdown();
  const [position, setPosition] = useState<CSSProperties>();
  const chosen = rows.filter((row) => selected.includes(row.companyId));
  const summary = chosen.length === 0 ? 'Selecione as empresas' : chosen.length === 1 ? chosen[0].tradeName : `${chosen.length} empresas selecionadas`;
  const { open, close, triggerRef, panelRef } = dropdown;

  // O corpo do modal rola e cortaria um painel absoluto: o painel é fixo, alinhado ao gatilho, abre para cima
  // quando falta espaço embaixo e fecha só quando rola algo que move o gatilho (não o próprio painel ou um campo).
  useLayoutEffect(() => {
    if (!open) return;
    const place = () => {
      const rect = triggerRef.current?.getBoundingClientRect();
      if (!rect) return;
      const below = window.innerHeight - rect.bottom - 16;
      const above = rect.top - 16;
      setPosition(below < 200 && above > below
        ? { top: 'auto', bottom: window.innerHeight - rect.top + 6, left: rect.left, width: rect.width, maxHeight: above }
        : { top: rect.bottom + 6, left: rect.left, width: rect.width, maxHeight: below });
    };
    const closeOnScroll = (event: Event) => {
      const scrolled = event.target instanceof Document ? event.target.documentElement : event.target;
      if (scrolled instanceof Node && scrolled.contains(triggerRef.current)) close();
    };
    place();
    window.addEventListener('resize', place);
    window.addEventListener('scroll', closeOnScroll, true);
    return () => {
      window.removeEventListener('resize', place);
      window.removeEventListener('scroll', closeOnScroll, true);
    };
  }, [open, close, triggerRef, panelRef]);

  return <div ref={dropdown.rootRef} className="field dropdown users-company-select">
    <span id="companies-label">Empresas com acesso <b>*</b></span>
    <button ref={triggerRef} type="button" className={`users-company-select__trigger${chosen.length ? '' : ' is-empty'}`} aria-haspopup="menu" aria-expanded={open} aria-controls="companies-menu" aria-labelledby="companies-label companies-summary" aria-describedby="companies-hint" onClick={dropdown.toggle} onKeyDown={dropdown.onTriggerKeyDown}>
      <span id="companies-summary">{summary}</span>
      <ChevronDown className="dropdown-chevron" size={16} aria-hidden="true" />
    </button>
    <small id="companies-hint" className="field-hint">Convites pendentes reservam vagas por 24 horas.</small>
    <div id="companies-menu" ref={panelRef} role="menu" aria-labelledby="companies-label" className={`dropdown-panel users-company-select__panel${open ? ' is-open' : ''}`} style={position} inert={!open}>
      {rows.map((row) => {
        const checked = selected.includes(row.companyId);
        const disabled = !checked && (row.status !== 'ACTIVE' || (!existing.includes(row.companyId) && row.available === 0));
        return <button type="button" role="menuitemcheckbox" aria-checked={checked} disabled={disabled} key={row.companyId}
          className={`dropdown-item users-company-option${checked ? ' is-checked' : ''}`}
          onClick={() => onChange(checked ? selected.filter((id) => id !== row.companyId) : [...selected, row.companyId])}>
          <span className="users-company-option__check" aria-hidden="true"><Check size={13} /></span>
          <span className="users-company-option__name">{row.tradeName}<small>{row.status !== 'ACTIVE' ? 'Empresa indisponível' : `${row.occupied} ocupadas · ${row.reserved} reservadas`}</small></span>
          <strong>{row.available} de {row.limit} livres</strong>
        </button>;
      })}
    </div>
  </div>;
}

export function UserAccessModal({ target, accountId, viewer, rows, onClose, onSaved, onStale, onLocate }: {
  target: AccessTarget;
  accountId: string;
  viewer: User;
  rows: UserCapacity[];
  onClose: () => void;
  onSaved: (kind: 'invite' | 'access' | 'profile') => void;
  onStale: () => void;
  onLocate: (email: string) => void;
}) {
  const client = useQueryClient();
  const inviting = target.kind === 'invite';
  const accessEditable = inviting || canEditUserAccess(target.item);
  const editingOwnProfile = target.kind === 'member' && !accessEditable && target.item.id === viewer.id;
  const nameEditable = inviting || editingOwnProfile || (target.kind === 'invitation' && accessEditable);
  const [initialProfile] = useState(viewer);
  const [initial] = useState(() => {
    const initialAccess = initialDraft(target, rows);
    return editingOwnProfile ? { ...initialAccess, name: initialProfile.name, email: initialProfile.email } : initialAccess;
  });
  const [draft, setDraft] = useState(initial);
  const [key, setKey] = useState(() => crypto.randomUUID());
  const [error, setError] = useState<SaveError | null>(null);
  const [permissionsOpen, setPermissionsOpen] = useState(false);
  const modalRef = useRef<HTMLElement>(null);
  const errorRef = useRef<HTMLDivElement>(null);
  const permissionsButton = useRef<HTMLButtonElement>(null);
  const submitting = useRef(false);
  const name = draft.name.trim();
  const canSave = editingOwnProfile ? name !== initial.name : accessEditable && rows.length > 0;

  function update(patch: Partial<Draft>) {
    setDraft(current => ({ ...current, ...patch }));
    setKey(crypto.randomUUID());
    setError(null);
  }

  const email = draft.email.trim().toLowerCase();
  const save = useMutation({
    mutationFn: async () => {
      if (editingOwnProfile) {
        const saved = await api.updateProfile({ name, expectedVersion: initialProfile.profileVersion });
        client.setQueryData(['me'], saved);
        return;
      }
      const access = { companyIds: draft.companyIds, roleLabel: draft.roleLabel, permissions: sortByCatalog(draft.permissions) };
      if (target.kind === 'invite') await api.inviteUser(accountId, { name, email, ...access }, key);
      else if (target.kind === 'invitation') await api.updateInvitationAccess(accountId, target.item.id, { version: target.item.version, ...access, ...(name !== initial.name && { name }) }, key);
      else await api.updateMemberAccess(accountId, target.item.id, { version: target.item.version, ...access }, key);
    },
    onSuccess: () => onSaved(inviting ? 'invite' : editingOwnProfile ? 'profile' : 'access'),
    onError: cause => setError(saveError(cause)),
    onSettled: () => { submitting.current = false; },
  });

  useEffect(() => { if (error) errorRef.current?.focus(); }, [error]);

  function requestClose() {
    if (submitting.current) return;
    if (!sameDraft(draft, initial) && !window.confirm('Descartar alterações?')) return;
    onClose();
  }

  // O listener dura o modal inteiro e lê o estado atualizado sem restaurar o foco a cada renderização.
  const latest = useRef({ permissionsOpen, requestClose });
  useLayoutEffect(() => { latest.current = { permissionsOpen, requestClose }; });
  useEffect(() => {
    const previousFocus = document.activeElement;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    (modalRef.current?.querySelector<HTMLElement>('[data-initial-focus]') ?? modalRef.current?.querySelector('button'))?.focus();
    function onKeyDown(event: KeyboardEvent) {
      if (latest.current.permissionsOpen) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        latest.current.requestClose();
        return;
      }
      if (event.key !== 'Tab') return;
      const controls = [...(modalRef.current?.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled), select:not(:disabled)') ?? [])]
        .filter(element => !element.closest('[inert]') && element.getClientRects().length > 0);
      if (!controls.length) { event.preventDefault(); modalRef.current?.focus(); return; }
      const first = controls[0];
      const last = controls[controls.length - 1];
      const focus = document.activeElement;
      const focusOutside = !modalRef.current?.contains(focus);
      if (event.shiftKey && (focus === first || focusOutside)) { event.preventDefault(); last.focus(); }
      else if (!event.shiftKey && (focus === last || focusOutside)) { event.preventDefault(); first.focus(); }
    }
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      document.body.style.overflow = previousOverflow;
      if (previousFocus instanceof HTMLElement) previousFocus.focus();
    };
  }, []);

  function submit(event: FormEvent) {
    event.preventDefault();
    if (!canSave || submitting.current) return;
    setError(null);
    if (nameEditable && !name) {
      setError({ message: 'Informe um nome válido.' });
      return;
    }
    if (inviting && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      setError({ message: 'Informe um e-mail válido.' });
      return;
    }
    if (accessEditable && target.kind !== 'member' && draft.companyIds.length === 0) {
      setError({ message: 'Selecione ao menos uma empresa.' });
      return;
    }
    submitting.current = true;
    save.mutate();
  }

  function closePermissions(next?: Selection) {
    if (next && sortByCatalog(next).join() !== sortByCatalog(draft.permissions).join()) update({ permissions: next });
    setPermissionsOpen(false);
    permissionsButton.current?.focus();
  }

  const locateMember = target.kind === 'invite' && error?.code === 'USER_ALREADY_LINKED';
  const reloadData = error?.status === 409 && !locateMember && error.code !== 'OWNER_PROTECTED';
  const title = inviting ? 'Convidar usuário' : target.kind === 'invitation'
    ? accessEditable ? 'Editar convite' : 'Detalhes do convite'
    : 'Editar usuário';
  const description = target.kind === 'invite' ? 'A pessoa receberá um e-mail para criar ou acessar sua conta.'
    : target.kind === 'invitation' ? (target.item.status === 'REVOKED' ? 'Este convite foi cancelado.'
      : target.item.status === 'EXPIRED' ? 'Este convite expirou.' : 'Alterar as empresas gera um novo link de convite válido por 24 horas.')
    : accessEditable ? 'Marque as empresas que esta pessoa poderá usar.' : 'O titular da conta tem acesso a todas as empresas da contratação.';

  return <div className="drawer-backdrop users-modal-backdrop" onMouseDown={event => {
    if (event.target === event.currentTarget && !permissionsOpen) requestClose();
  }}>
    <section ref={modalRef} className="drawer users-modal" role="dialog" aria-modal="true" aria-labelledby="users-modal-title" aria-describedby="users-modal-description" tabIndex={-1}>
      <header className="drawer__header">
        <div>
          <p className="eyebrow">CADASTRO DE USUÁRIOS</p>
          <h2 id="users-modal-title">{title}</h2>
          <p id="users-modal-description">{description}</p>
        </div>
        <button type="button" className="icon-button" data-workspace-close onClick={requestClose} disabled={save.isPending} aria-label="Fechar"><X size={20} /></button>
      </header>
      <form onSubmit={submit} noValidate>
        <div className="drawer__body users-modal__body">
          <fieldset className="users-modal__fields" disabled={save.isPending}>
            <div className="form-grid form-grid--two">
              <label className="field"><span>Nome {nameEditable && <b>*</b>}</span>
                <input data-initial-focus={nameEditable ? '' : undefined} maxLength={200} value={draft.name} readOnly={!nameEditable} onChange={event => update({ name: event.target.value })} placeholder="Nome completo" />
              </label>
              <label className="field"><span>E-mail {inviting && <b>*</b>}</span>
                <input type="email" maxLength={254} value={draft.email} readOnly={!inviting} onChange={event => update({ email: event.target.value })} placeholder="pessoa@exemplo.com" autoComplete="email" />
              </label>
            </div>
            {accessEditable ? <div className="form-grid form-grid--two users-access-fields">
              <CompanySelect rows={rows} selected={draft.companyIds} existing={target.kind === 'invite' ? [] : initial.companyIds} onChange={companyIds => update({ companyIds })} />
              <label className="field">
                <span id="role-label">Classificação</span>
                <select value={draft.roleLabel} aria-labelledby="role-label" aria-describedby="role-hint" onChange={event => {
                  const roleLabel = ROLE_LABELS.find(label => label === event.target.value);
                  if (roleLabel) update({ roleLabel });
                }}>
                  {ROLE_LABELS.map(label => <option key={label} value={label}>{companyRoleLabel(label)}</option>)}
                </select>
                <small id="role-hint" className="field-hint">Só identificação. Não concede acesso.</small>
              </label>
            </div> : <div className="form-grid form-grid--two">
              <label className="field"><span>Empresas com acesso</span><input readOnly value={userCompanyNames(target.item).join(', ') || 'Nenhuma empresa'} /></label>
              <label className="field"><span>Classificação</span><input readOnly value={companyRoleLabel(draft.roleLabel)} /></label>
            </div>}
            {accessEditable && target.kind === 'member' && draft.companyIds.length === 0 && <p className="users-modal__hint">Salvar sem empresas desativa o acesso nesta contratação.</p>}
          </fieldset>
          {error && <div ref={errorRef} tabIndex={-1} className="inline-error users-modal__error" role="alert">
            <span id="user-access-error">{error.message}</span>
            {locateMember && <button type="button" className="button button--secondary" onClick={() => onLocate(email)}>Localizar na lista</button>}
            {error.code === 'PERMISSION_DEPENDENCY_MISSING' && <button type="button" className="button button--secondary" onClick={() => setPermissionsOpen(true)}>Revisar permissões</button>}
            {reloadData && <button type="button" className="button button--secondary" onClick={onStale}>Recarregar dados</button>}
          </div>}
        </div>
        <footer className="drawer__footer users-modal__footer">
          <button className="button button--secondary" type="button" disabled={save.isPending} data-workspace-close onClick={requestClose}>{editingOwnProfile || accessEditable ? 'Cancelar' : 'Fechar'}</button>
          <div className="users-modal__permission-action">
            <button ref={permissionsButton} className="button button--secondary" type="button" aria-describedby="permissions-summary" disabled={!accessEditable || save.isPending} onClick={() => setPermissionsOpen(true)}>Permissões de usuário</button>
            <span id="permissions-summary">{selectionSummary(draft.permissions)}</span>
          </div>
          {(editingOwnProfile || accessEditable) && <button className="button button--primary" type="submit" disabled={save.isPending || !canSave} aria-describedby={error ? 'user-access-error' : undefined}>
            {target.kind === 'invite' ? <MailPlus size={16} /> : <Save size={16} />}
            {save.isPending ? 'Salvando...' : inviting ? 'Enviar convite' : 'Salvar alterações'}
          </button>}
        </footer>
      </form>
      {permissionsOpen && <PermissionsDialog subject={draft.name.trim() || email} initial={draft.permissions}
        onApply={closePermissions} onCancel={closePermissions} />}
    </section>
  </div>;
}
