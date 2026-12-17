import './zod-csp';
import '@fontsource-variable/ibm-plex-sans';
import '@fontsource-variable/space-grotesk';
import { lazy, StrictMode, Suspense, useEffect } from 'react';
import { createRoot } from 'react-dom/client';
import { MutationCache, QueryCache, QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query';
import { createBrowserRouter, createRoutesFromElements, Navigate, Route, RouterProvider, useLocation } from 'react-router';
import { RefreshCw } from 'lucide-react';
import { type ScreenId } from '@gestaonf/permissions';
import { api, ApiError } from './api/client';
import { Brand } from './components/Brand';
import { installLockedFieldGuard } from './components/locked-fields';
import { installNewVersionReload } from './components/new-version-reload';
import { RouteErrorPage } from './components/RouteErrorPage';
import { billingGate, isBillingDisabled } from './features/billing/billing-gate';
import { landingPath } from './features/permissions/screens';
import { anyCompanyCanOpen } from './features/permissions/usePermissions';
import { refreshCompanyAccess } from './components/company-access-refresh';
import './styles.css';

const AuthScreen = lazy(() => import('./features/auth/AuthScreen').then((module) => ({ default: module.AuthScreen })));
const CustomersPage = lazy(() => import('./features/customers/CustomersPage').then((module) => ({ default: module.CustomersPage })));
const ServicesPage = lazy(() => import('./features/services/ServicesPage').then((module) => ({ default: module.ServicesPage })));
const CompanyPage = lazy(() => import('./features/companies/CompanyPage').then((module) => ({ default: module.CompanyPage })));
const SalesPage = lazy(() => import('./features/sales/SalesPage').then((module) => ({ default: module.SalesPage })));
const FinancePage = lazy(() => import('./features/finance/FinancePage').then((module) => ({ default: module.FinancePage })));
const ReportsPage = lazy(() => import('./features/reports/ReportsPage').then((module) => ({ default: module.ReportsPage })));
const FiscalPage = lazy(() => import('./features/fiscal/FiscalPage').then((module) => ({ default: module.FiscalPage })));
const SettingsPage = lazy(() => import('./features/settings/SettingsPage').then((module) => ({ default: module.SettingsPage })));
const XmlDeliveryPage = lazy(() => import('./features/fiscal/XmlDeliveryPage').then((module) => ({ default: module.XmlDeliveryPage })));
const CrmPage = lazy(() => import('./features/crm/CrmPage').then((module) => ({ default: module.CrmPage })));
const AgendaPage = lazy(() => import('./features/crm/AgendaPage').then((module) => ({ default: module.AgendaPage })));
const ProposalsPage = lazy(() => import('./features/crm/ProposalsPage').then((module) => ({ default: module.ProposalsPage })));
const FormsPage = lazy(() => import('./features/crm/forms/FormsPage').then((module) => ({ default: module.FormsPage })));
const PublicFormPage = lazy(() => import('./features/crm/forms/PublicFormPage').then((module) => ({ default: module.PublicFormPage })));
const NiloPage = lazy(() => import('./features/nilo/NiloPage').then((module) => ({ default: module.NiloPage })));
const NoAccessPage = lazy(() => import('./features/permissions/NoAccessPage').then((module) => ({ default: module.NoAccessPage })));
const UsersPage = lazy(() => import('./features/users/UsersPage').then((module) => ({ default: module.UsersPage })));
const ProfilePage = lazy(() => import('./features/profile/ProfilePage').then((module) => ({ default: module.ProfilePage })));
const AcceptInvitationPage = lazy(() => import('./features/users/AcceptInvitationPage').then((module) => ({ default: module.AcceptInvitationPage })));
const PlansPage = lazy(() => import('./features/billing/PlansPage').then((module) => ({ default: module.PlansPage })));
const PaymentPage = lazy(() => import('./features/billing/PaymentPage').then((module) => ({ default: module.PaymentPage })));
const ResetPasswordPage = lazy(() => import('./features/auth/ResetPasswordPage').then((module) => ({ default: module.ResetPasswordPage })));

/** Spec 8.3: negação de acesso recarrega as permissões efetivas; a tela se reajusta pelo SessionGate/WorkspaceLayout. */
const refreshAccess = (error: unknown) => {
  if (!(error instanceof ApiError) || (error.code !== 'PERMISSION_DENIED' && error.code !== 'ACCOUNT_OWNER_REQUIRED' && error.code !== 'BILLING_REQUIRED' && error.code !== 'COMPANY_READ_ONLY')) return;
  // A mesma falha pode ser tratada também pelo filtro local; a fronteira comum
  // compartilha a recarga, inclusive quando o efeito local executar mais tarde.
  void refreshCompanyAccess(queryClient, error).catch(() => { /* SessionGate apresenta o erro de companies com tentativa explícita. */ });
};
const queryClient = new QueryClient({
  queryCache: new QueryCache({ onError: (error, query) => { if (query.queryKey[0] !== 'public-form') refreshAccess(error); } }),
  mutationCache: new MutationCache({ onError: (error, _variables, _context, mutation) => {
    if (mutation.options.mutationKey?.[0] !== 'public-form') refreshAccess(error);
  } }),
  defaultOptions: { queries: { retry: false, staleTime: 15_000, refetchOnWindowFocus: false } },
});
queryClient.setQueryDefaults(['companies'], { refetchOnWindowFocus: true });

/** `/nilo` é o endereço antigo do Nero: preserva a empresa pedida (`?empresa=`). */
function NiloRedirect() { return <Navigate to={`/nero${useLocation().search}`} replace />; }

/** `fiscal-fator-r` é uma aba da área Fiscal, aberta pela permissão de `fiscal-tax` (Spec Anexo IV §11). */
type GatePage = ScreenId | 'no-access' | 'home' | 'plans' | 'payment' | 'fiscal-fator-r';

function SessionGate({ page }: { page: GatePage }) {
  const location = useLocation();
  useEffect(() => { document.title = `GestãoNF · ${page === 'profile' ? 'Meu perfil' : page === 'plans' ? 'Planos' : page === 'payment' ? 'Pagamento' : page === 'settings' ? 'Configurações' : page === 'fiscal-series' ? 'Séries fiscais' : page === 'fiscal-tax' ? 'Tributação' : page === 'fiscal-fator-r' ? 'Fator R' : page === 'fiscal-xml' ? 'Envio de XML' : page === 'services' ? 'Serviços' : page === 'company' ? 'Empresa' : page === 'sales' ? 'Portal de Serviços' : page === 'finance' ? 'Financeiro' : page === 'reports' ? 'Relatórios' : page === 'crm' ? 'CRM' : page === 'agenda' ? 'Agenda' : page === 'proposals' ? 'Propostas' : page === 'forms' ? 'Formulários' : page === 'nero' ? 'Nero' : page === 'no-access' ? 'Sem acesso' : page === 'users' ? 'Usuários' : 'Clientes'}`; }, [page]);
  const session = useQuery({ queryKey: ['me'], queryFn: api.me });
  const companies = useQuery({ queryKey: ['companies'], queryFn: api.companies, enabled: session.isSuccess, refetchOnWindowFocus: true, refetchInterval: 15 * 60_000 });
  // Sem empresa, o destino depende dos planos (Spec 12.1); com empresas, a lista basta.
  const plans = useQuery({ queryKey: ['billing', 'plans'], queryFn: api.billingPlans, enabled: companies.isSuccess && companies.data.length === 0 });
  if (session.isPending) return <div className="startup"><Brand /><div className="loading-line" /><p>Carregando sua área de trabalho...</p></div>;
  if (session.error instanceof ApiError && session.error.status === 401) return <Suspense fallback={
    <div className="startup"><Brand /><div className="loading-line" /><p>Carregando acesso...</p></div>
  }><AuthScreen /></Suspense>;
  if (session.isError) return <div className="startup"><Brand /><p>{session.error instanceof Error ? session.error.message : 'Não foi possível carregar o sistema.'}</p><button className="button button--primary" onClick={() => session.refetch()}><RefreshCw size={16} /> Tentar novamente</button></div>;
  if (page === 'profile') return <Suspense fallback={<div className="startup"><Brand /><div className="loading-line" /></div>}><ProfilePage user={session.data} companies={companies.data} /></Suspense>;
  if (companies.isPending) return <div className="startup"><Brand /><div className="loading-line" /><p>Carregando suas empresas...</p></div>;
  if (companies.isError) return <div className="startup"><Brand /><p>Não foi possível carregar suas empresas.</p><button className="button button--primary" onClick={() => companies.refetch()}><RefreshCw size={16} /> Tentar novamente</button></div>;
  const target = billingGate(page, companies.data, isBillingDisabled(plans.error) ? 'BILLING_OFF' : plans.data);
  if (target === 'loading') {
    if (plans.isError && !isBillingDisabled(plans.error)) return <div className="startup"><Brand /><p>Não foi possível carregar seus planos.</p><button className="button button--primary" onClick={() => plans.refetch()}><RefreshCw size={16} /> Tentar novamente</button></div>;
    return <div className="startup"><Brand /><div className="loading-line" /><p>Carregando seus planos...</p></div>;
  }
  if (target && location.pathname !== target) return <Navigate to={target} replace />;
  if (page === 'plans' || page === 'payment') return <Suspense fallback={<div className="startup"><Brand /><div className="loading-line" /></div>}>{page === 'plans'
    ? <PlansPage user={session.data} companies={companies.data} /> : <PaymentPage user={session.data} companies={companies.data} />}</Suspense>;
  if (companies.data.length > 0 && page !== 'no-access') {
    const canOpen = (screen: ScreenId) => anyCompanyCanOpen(companies.data, screen);
    const screen = page === 'fiscal-fator-r' ? 'fiscal-tax' : page;
    if (screen === 'home' || !canOpen(screen)) return <Navigate to={landingPath(canOpen)} replace />;
  }
  return <Suspense fallback={<div className="startup"><Brand /><div className="loading-line" /><p>Carregando sua área de trabalho...</p></div>}>
    {page === 'settings' ? <SettingsPage user={session.data} /> : page === 'fiscal-series' || page === 'fiscal-tax' || page === 'fiscal-fator-r' ? <FiscalPage user={session.data} mode={page === 'fiscal-series' ? 'series' : page === 'fiscal-tax' ? 'tax' : 'fator-r'} /> : page === 'fiscal-xml' ? <XmlDeliveryPage user={session.data} /> : page === 'services' ? <ServicesPage user={session.data} /> : page === 'company' ? <CompanyPage user={session.data} /> : page === 'sales' ? <SalesPage user={session.data} /> : page === 'finance' ? <FinancePage user={session.data} /> : page === 'reports' ? <ReportsPage user={session.data} /> : page === 'crm' ? <CrmPage user={session.data} /> : page === 'agenda' ? <AgendaPage user={session.data} /> : page === 'proposals' ? <ProposalsPage user={session.data} /> : page === 'forms' ? <FormsPage user={session.data} /> : page === 'no-access' ? <NoAccessPage user={session.data} /> : page === 'nero' ? <NiloPage user={session.data} /> : page === 'users' ? <UsersPage user={session.data} /> : <CustomersPage user={session.data} />}
  </Suspense>;
}

const router = createBrowserRouter(createRoutesFromElements(
  <Route errorElement={<RouteErrorPage />}>
    <Route path="/meu-perfil" element={<SessionGate page="profile" />} />
    <Route path="/planos" element={<SessionGate page="plans" />} />
    <Route path="/pagamento" element={<SessionGate page="payment" />} />
    <Route path="/config" element={<SessionGate page="settings" />} />
    <Route path="/Clientes" element={<SessionGate page="customers" />} />
    <Route path="/serviço" element={<SessionGate page="services" />} />
    <Route path="/servicos" element={<SessionGate page="services" />} />
    <Route path="/Servicos" element={<SessionGate page="services" />} />
    <Route path="/empresa" element={<SessionGate page="company" />} />
    <Route path="/portal-de-servicos" element={<SessionGate page="sales" />} />
    <Route path="/financeiro" element={<SessionGate page="finance" />} />
    <Route path="/relatorios" element={<SessionGate page="reports" />} />
    <Route path="/relatorios/:type" element={<SessionGate page="reports" />} />
    <Route path="/fiscal" element={<Navigate to="/fiscal/series" replace />} />
    <Route path="/fiscal/series" element={<SessionGate page="fiscal-series" />} />
    <Route path="/fiscal/tributacao" element={<SessionGate page="fiscal-tax" />} />
    <Route path="/fiscal/fator-r" element={<SessionGate page="fiscal-fator-r" />} />
    <Route path="/envioxml" element={<SessionGate page="fiscal-xml" />} />
    <Route path="/crm" element={<SessionGate page="crm" />} />
    <Route path="/agenda" element={<SessionGate page="agenda" />} />
    <Route path="/propostas" element={<SessionGate page="proposals" />} />
    <Route path="/formularios" element={<SessionGate page="forms" />} />
    <Route path="/sem-acesso" element={<SessionGate page="no-access" />} />
    <Route path="/nero" element={<SessionGate page="nero" />} />
    <Route path="/usuarios" element={<SessionGate page="users" />} />
    <Route path="/aceitar-convite" element={<Suspense fallback={<div className="startup"><Brand /><div className="loading-line" /></div>}><AcceptInvitationPage /></Suspense>} />
    <Route path="/redefinir-senha" element={<Suspense fallback={<div className="startup"><Brand /><div className="loading-line" /></div>}><ResetPasswordPage /></Suspense>} />
    <Route path="/f/:slug" element={<Suspense fallback={<main className="startup" role="status" style={{ fontFamily: 'system-ui, sans-serif' }}>Carregando formulário…</main>}><PublicFormPage /></Suspense>} />
    <Route path="/nilo" element={<NiloRedirect />} />
    <Route path="*" element={<SessionGate page="home" />} />
  </Route>,
));

installLockedFieldGuard();
installNewVersionReload();

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>
  </StrictMode>,
);
