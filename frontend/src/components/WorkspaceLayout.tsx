import { useEffect, useRef, useState } from 'react';
import type { CSSProperties, MouseEvent, ReactNode } from 'react';
import { Link, Navigate, useLocation, useNavigate } from 'react-router';
import { ChevronDown, ChevronLeft, ChevronRight, Menu, Plus, Settings, X } from 'lucide-react';
import { canOpenScreen, type ScreenGroup, type ScreenId, type ScreenViewer } from '@gestaonf/permissions';
import type { Company, User } from '../api/client';
import { UserAvatar } from './UserAvatar';
import { UserMenu } from './UserMenu';
import { useDropdown } from './useDropdown';
import { companyRoleLabel } from '../utils/format';
import { landingPath, menuEntries, QUICK_ACTIONS, screenForPath, type NavGroup, type NavLeaf } from '../features/permissions/screens';
import { anyCompanyCanOpen, permissionView, quickActionCompanies, WorkspaceAccessRevoked } from '../features/permissions/usePermissions';
import { RegistrationDialog } from './RegistrationDialog';
import { SupportWidget } from '../features/support/SupportWidget';
import { HeaderNoticeSlot } from './ActionToast';
import { NfseRejectionNotices } from '../features/fiscal/NfseRejectionNotices';
import { BillingNotices } from '../features/billing/BillingNotices';
import { ReadOnlyCompanyBar } from '../features/billing/ReadOnlyCompanyBar';
import './dropdown.css';
import './workspace-sidebar.css';
import { confirmLeave } from './leave-guard';
import './workspace-header.css';

const MOBILE_QUERY = '(max-width: 959px)';
const COLLAPSED_KEY = 'gestaonf.sidebarCollapsed';

function readCollapsed() {
  try { return window.localStorage.getItem(COLLAPSED_KEY) === '1'; } catch { return false; }
}

export function WorkspaceLayout({ user, companies, operationCompanyId, supportCompanyId, onLogout, loggingOut, onboarding = false, className = '', children }: {
  user: User;
  companies?: Company[];
  /** Empresa do formulário, modal ou comando aberto na tela: se o acesso a ela for revogado, a tela é bloqueada. */
  operationCompanyId?: string;
  /** Empresa da conversa do suporte quando a tela está em escopo de uma única empresa. Sem ela, o suporte pergunta antes de conversar. */
  supportCompanyId?: string;
  onLogout: () => void;
  loggingOut: boolean;
  onboarding?: boolean;
  className?: string;
  children: ReactNode;
}) {
  const location = useLocation();
  const [mobile, setMobile] = useState(() => window.matchMedia(MOBILE_QUERY).matches);
  const [mobileOpen, setMobileOpen] = useState(false);
  const [collapsed, setCollapsed] = useState(readCollapsed);
  const [noticeSlot, setNoticeSlot] = useState<HTMLDivElement | null>(null);
  const [billingSlot, setBillingSlot] = useState<HTMLDivElement | null>(null);
  const sidebarRef = useRef<HTMLElement>(null);
  const menuRef = useRef<HTMLButtonElement>(null);
  const quick = useDropdown();
  const [shortcutChoice, setShortcutChoice] = useState<(typeof QUICK_ACTIONS)[number] | null>(null);
  // O papel mostrado vem da empresa do contexto da tela; sem contexto, da única empresa do usuário (várias empresas ficam com o rótulo genérico).
  const company = companies?.find((item) => item.id === (supportCompanyId ?? operationCompanyId)) ?? (companies?.length === 1 ? companies[0] : undefined);
  const section = screenForPath(location.pathname);
  const navigate = useNavigate();
  /** Onboarding (sem empresa): só Empresa, para cadastrar a primeira. */
  const onboardingViewer: ScreenViewer = { accountOwner: false, permissions: new Set(['company.access']) };
  const canOpen = (screen: ScreenId) => onboarding ? canOpenScreen(onboardingViewer, screen) : anyCompanyCanOpen(companies ?? [], screen);
  const entries = menuEntries(canOpen);
  const canAct = (screen: ScreenId, permission: (typeof QUICK_ACTIONS)[number]['requires']) => quickActionCompanies(companies ?? [], screen, permission).length > 0;
  const quickActions = onboarding ? [] : QUICK_ACTIONS.filter(action => canAct(action.screen, action.requires));
  const canSell = !onboarding && canAct('sales', 'sales.create');
  const showNero = onboarding || canOpen('nero');
  const isCollapsed = collapsed && !mobile;
  const contextRevoked = !onboarding && !!companies && !!operationCompanyId && !!section
    && !canOpenScreen(permissionView(companies, operationCompanyId).viewer, section);
  const shortcutPath = (action: (typeof QUICK_ACTIONS)[number], target: string) => `${action.path}&origem=atalho&empresa=${encodeURIComponent(target)}`;
  function openShortcut(event: MouseEvent, action: (typeof QUICK_ACTIONS)[number]) {
    const targets = quickActionCompanies(companies ?? [], action.screen, action.requires);
    if (targets.length !== 1) { event.preventDefault(); closeNavigation(); setShortcutChoice(action); }
  }
  function actionPath(action: (typeof QUICK_ACTIONS)[number]) {
    const targets = quickActionCompanies(companies ?? [], action.screen, action.requires);
    return targets.length === 1 ? shortcutPath(action, targets[0].id) : action.path;
  }

  const activeGroup = entries.find((entry): entry is NavGroup => 'group' in entry && entry.items.some((item) => item.id === section))?.group;
  const [openGroups, setOpenGroups] = useState<ScreenGroup[]>(() => onboarding ? ['records'] : activeGroup ? [activeGroup] : []);

  useEffect(() => {
    if (activeGroup) setOpenGroups((current) => current.includes(activeGroup) ? current : [...current, activeGroup]);
  }, [activeGroup]);

  useEffect(() => {
    try { window.localStorage.setItem(COLLAPSED_KEY, collapsed ? '1' : '0'); } catch { /* preferência apenas local */ }
  }, [collapsed]);

  useEffect(() => {
    const query = window.matchMedia(MOBILE_QUERY);
    const update = () => { setMobile(query.matches); setMobileOpen(false); };
    query.addEventListener('change', update);
    return () => query.removeEventListener('change', update);
  }, []);

  useEffect(() => {
    if (!mobile || !mobileOpen) return;
    const overflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    const menuButton = menuRef.current;
    sidebarRef.current?.querySelector<HTMLButtonElement>('button')?.focus();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') { setMobileOpen(false); return; }
      if (event.key !== 'Tab') return;
      const elements = Array.from(sidebarRef.current?.querySelectorAll<HTMLElement>('a[href], button:not([disabled])') ?? [])
        .filter((element) => element.getClientRects().length > 0 && !element.closest('[inert]'));
      if (!elements?.length) return;
      const first = elements[0];
      const last = elements[elements.length - 1];
      if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
      if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.body.style.overflow = overflow;
      document.removeEventListener('keydown', onKeyDown);
      menuButton?.focus();
    };
  }, [mobile, mobileOpen]);

  const closeQuick = quick.close;
  useEffect(() => { if (isCollapsed) closeQuick(); }, [isCollapsed, closeQuick]);

  const closeNavigation = () => { setMobileOpen(false); quick.close(); };

  function toggleGroup(group: ScreenGroup) {
    if (isCollapsed) {
      setCollapsed(false);
      setOpenGroups((current) => current.includes(group) ? current : [...current, group]);
      return;
    }
    setOpenGroups((current) => current.includes(group) ? current.filter((item) => item !== group) : [...current, group]);
  }

  function renderLeaf(item: NavLeaf, variant: 'top' | 'sub') {
    const Icon = item.icon;
    const base = variant === 'top' ? 'workspace-nav-link' : 'workspace-subnav__link';
    const content = <>
      <Icon size={variant === 'top' ? 21 : 19} strokeWidth={1.7} aria-hidden="true" />
      <span className={variant === 'top' ? 'workspace-nav-link__label' : undefined}>{item.label}</span>
    </>;
    if (onboarding && item.id !== 'company') {
      return <button key={item.id} type="button" className={`${base} ${base}--disabled`} disabled title="Cadastre uma empresa para liberar esta opção">{content}</button>;
    }
    const active = section === item.id;
    return <Link key={item.id} to={item.path} state={{ workspaceNav: true }} className={`${base}${active ? ' is-active' : ''}`} aria-current={active ? 'page' : undefined} aria-label={item.label} title={isCollapsed ? item.label : undefined} onClick={closeNavigation}>{content}</Link>;
  }

  // Rede para revogação ou refetch de ['companies'] (Spec 8.3). Só com a empresa resolvida, para não redirecionar no primeiro render da página.
  if (!onboarding && companies && section && !canOpen(section)) return <Navigate to={landingPath(canOpen)} replace />;

  return <div className={`app-shell client-workspace workspace-layout${mobileOpen ? ' workspace-layout--menu-open' : ''}${isCollapsed ? ' workspace-layout--collapsed' : ''} ${className}`}>
    <a className="workspace-skip-link" href="#workspace-main">Ir para o conteúdo</a>
    {mobileOpen && <button type="button" className="workspace-menu-backdrop" aria-label="Fechar menu de navegação" onClick={() => setMobileOpen(false)} />}
    <aside id="workspace-sidebar" ref={sidebarRef} className="workspace-sidebar" role={mobile && mobileOpen ? 'dialog' : undefined} aria-modal={mobile && mobileOpen ? true : undefined} aria-label="Menu principal" aria-hidden={mobile && !mobileOpen ? true : undefined} inert={mobile && !mobileOpen}
      onClickCapture={(event) => {
        if (event.target instanceof Element && event.target.closest('a[href]') && !confirmLeave()) {
          event.preventDefault();
          event.stopPropagation();
        }
      }}>
      <button type="button" className="workspace-sidebar__collapse" onClick={() => setCollapsed((value) => !value)} aria-label={isCollapsed ? 'Expandir menu' : 'Recolher menu'} title={isCollapsed ? 'Expandir menu' : 'Recolher menu'}>
        {isCollapsed ? <ChevronRight size={16} strokeWidth={2.4} /> : <ChevronLeft size={16} strokeWidth={2.4} />}
      </button>
      <div className="workspace-sidebar__scroll">
        <div className="workspace-sidebar__brand">
          <Link to={onboarding ? '/empresa' : '/Clientes'} className="workspace-sidebar__brand-link" aria-label="GestãoNF" onClick={closeNavigation}>
            <img className="workspace-sidebar__logo" src="/gestaonf-logo.svg" alt="GestãoNF" width="182" height="38" />
            <img className="workspace-sidebar__mark" src="/favicon.svg" alt="" width="40" height="37" />
          </Link>
          <button type="button" className="workspace-sidebar__close" aria-label="Fechar menu" onClick={() => setMobileOpen(false)}><X size={20} /></button>
        </div>

        {(onboarding || canSell || quickActions.length > 0) && <div ref={quick.rootRef} className="dropdown workspace-cta">
          <div className={`workspace-cta__group${onboarding ? ' is-disabled' : ''}`}>
            {onboarding
              ? <button type="button" className="workspace-cta__main" disabled title="Cadastre uma empresa para liberar esta opção"><Plus size={19} strokeWidth={2.4} aria-hidden="true" /><span className="workspace-cta__label">Nova venda</span></button>
              : canSell && <Link to={actionPath(QUICK_ACTIONS[0])} className="workspace-cta__main" title={isCollapsed ? 'Nova venda' : undefined} aria-label="Nova venda" onClick={event => { openShortcut(event, QUICK_ACTIONS[0]); closeNavigation(); }}><Plus size={19} strokeWidth={2.4} aria-hidden="true" /><span className="workspace-cta__label">Nova venda</span></Link>}
            {(onboarding || (canSell && quickActions.length > 0)) && <span className="workspace-cta__divider" aria-hidden="true" />}
            {(onboarding || quickActions.length > 0) && <button ref={quick.triggerRef} type="button" className="workspace-cta__more" aria-label="Mais ações rápidas" aria-expanded={quick.open} aria-controls="workspace-quick-actions" disabled={onboarding} onClick={quick.toggle} onKeyDown={quick.onTriggerKeyDown}>
              <ChevronDown size={19} strokeWidth={2.4} aria-hidden="true" />
            </button>}
          </div>
          {quickActions.length > 0 && <div id="workspace-quick-actions" ref={quick.panelRef} className={`dropdown-panel workspace-cta__menu${quick.open ? ' is-open' : ''}`} inert={!quick.open}>
            {quickActions.map((action, index) => { const Icon = action.icon; return <Link key={action.path} to={actionPath(action)} className="dropdown-item" style={{ '--stagger': `${index * 35}ms` } as CSSProperties} onClick={event => { openShortcut(event, action); closeNavigation(); }}><Icon size={17} aria-hidden="true" />{action.label}</Link>; })}
          </div>}
        </div>}

        <nav className="workspace-sidebar__navigation" aria-label="Módulos">
          {entries.map((entry) => {
            if (!('group' in entry)) return renderLeaf(entry, 'top');
            const Icon = entry.icon;
            const open = openGroups.includes(entry.group) && !isCollapsed;
            const hasActive = entry.group === activeGroup;
            const listId = `workspace-subnav-${entry.group}`;
            return <div key={entry.group} className="workspace-nav-group">
              <button type="button" className={`workspace-nav-link${hasActive ? ' has-active' : ''}`} aria-expanded={open} aria-controls={listId} title={isCollapsed ? entry.label : undefined} onClick={() => toggleGroup(entry.group)}>
                <Icon size={21} strokeWidth={1.7} aria-hidden="true" />
                <span className="workspace-nav-link__label">{entry.label}</span>
                <ChevronDown className="workspace-nav-link__chevron" size={17} strokeWidth={2.2} aria-hidden="true" />
              </button>
              <div id={listId} className={`workspace-subnav${open ? ' is-open' : ''}`} inert={!open}>
                <div className="workspace-subnav__clip"><div className="workspace-subnav__list">{entry.items.map((item) => renderLeaf(item, 'sub'))}</div></div>
              </div>
            </div>;
          })}
        </nav>

        {showNero && <div className="workspace-sidebar__assistant">
          {onboarding
            ? <button type="button" className="workspace-nero workspace-nero--disabled" disabled title="Cadastre uma empresa para liberar esta opção"><span className="workspace-nero__icon"><img src="/nero-avatar.png" alt="" width={36} height={36} /></span><span className="workspace-nero__text"><strong>Nero</strong><small>Seu secretário no WhatsApp</small></span></button>
            : <Link to="/nero" className={`workspace-nero${section === 'nero' ? ' is-active' : ''}`} aria-current={section === 'nero' ? 'page' : undefined} aria-label="Nero" title={isCollapsed ? 'Nero' : undefined} onClick={closeNavigation}><span className="workspace-nero__icon"><img src="/nero-avatar.png" alt="" width={36} height={36} /></span><span className="workspace-nero__text"><strong>Nero</strong><small>Seu secretário no WhatsApp</small></span></Link>}
        </div>}

        <div className="workspace-sidebar__footer">
          <Link to="/meu-perfil" className="workspace-profile" aria-current={section === 'profile' ? 'page' : undefined} aria-label={`Meu perfil - ${user.name}`} title={isCollapsed ? 'Meu perfil' : undefined} onClick={closeNavigation}>
            <UserAvatar user={user} className="header-avatar workspace-profile__avatar" />
            <span className="workspace-profile__text"><strong title={user.name}>{user.name}</strong><small>Meu perfil</small></span>
          </Link>
          {!onboarding && <Link to="/config" className="workspace-settings-link" aria-label="Configurações" title="Configurações" aria-current={section === 'settings' ? 'page' : undefined} onClick={closeNavigation}>
            <Settings size={18} aria-hidden="true" />
          </Link>}
        </div>
      </div>
    </aside>
    <div className="workspace-content" inert={mobile && mobileOpen}>
      <header className="workspace-header">
        <button ref={menuRef} type="button" className="workspace-header__menu" onClick={() => setMobileOpen((value) => !value)} aria-label="Abrir menu de navegação" aria-controls="workspace-sidebar" aria-expanded={mobileOpen}>
          <Menu size={21} aria-hidden="true" />
        </button>
        <div ref={setNoticeSlot} className="workspace-header__notice" />
        <div className="workspace-header__end">
          <UserMenu user={user} roleLabel={onboarding ? 'Cadastro pendente' : companyRoleLabel(company?.roleLabel)} profileActive={section === 'profile'} onLogout={onLogout} loggingOut={loggingOut} />
        </div>
      </header>
      {contextRevoked && <div className="notice notice--error" role="alert">O acesso a esta empresa foi alterado. Os dados preenchidos foram preservados. Feche esta operação para continuar.</div>}
      <div ref={setBillingSlot} className="billing-banner-slot" />
      {!onboarding && companies && <ReadOnlyCompanyBar companies={companies} />}
      <HeaderNoticeSlot.Provider value={noticeSlot}>
      <WorkspaceAccessRevoked.Provider value={contextRevoked}>
        <div style={{ display: 'contents' }}
          onClickCapture={event => { if (contextRevoked && !(event.target instanceof Element && event.target.closest('[data-workspace-close]'))) { event.preventDefault(); event.stopPropagation(); } }}
          onChangeCapture={event => { if (contextRevoked) { event.preventDefault(); event.stopPropagation(); } }}
          onBlurCapture={event => { if (contextRevoked) event.stopPropagation(); }}
          onKeyDownCapture={event => { if (contextRevoked && event.key !== 'Escape' && event.key !== 'Tab' && !(event.target instanceof Element && event.target.closest('[data-workspace-close]'))) { event.preventDefault(); event.stopPropagation(); } }}
          onSubmitCapture={event => { if (contextRevoked) { event.preventDefault(); event.stopPropagation(); } }}>{children}</div>
      </WorkspaceAccessRevoked.Provider>
      </HeaderNoticeSlot.Provider>
      {/* Os três abaixo são irmãos: cada key precisa de prefixo próprio. Com a mesma key o React duplica os componentes na tela. */}
      {/* A ajuda fica acessível em qualquer escopo; a empresa da conversa só é informada quando o contexto da tela a identifica. */}
      {!onboarding && <SupportWidget key={`support-${user.id}`} userId={user.id} companyId={supportCompanyId} />}
      {!onboarding && <NfseRejectionNotices key={`nfse-${user.id}`} userId={user.id} />}
      {!onboarding && companies && <BillingNotices key={`billing-${user.id}`} companies={companies} slot={noticeSlot} compactSlot={billingSlot} />}
    </div>
    {shortcutChoice && <RegistrationDialog eyebrow="AÇÃO RÁPIDA" title="Escolha a empresa" description="Selecione o destino deste cadastro." panelClassName="shortcut-company-choice" initialFocus="button[data-company-choice]" onClose={() => setShortcutChoice(null)}>
      {() => <>{quickActionCompanies(companies ?? [], shortcutChoice.screen, shortcutChoice.requires).map(target => <button key={target.id} data-company-choice type="button" className="button button--secondary" onClick={() => { navigate(shortcutPath(shortcutChoice, target.id)); setShortcutChoice(null); }}>{target.tradeName}</button>)}</>}
    </RegistrationDialog>}
  </div>;
}
