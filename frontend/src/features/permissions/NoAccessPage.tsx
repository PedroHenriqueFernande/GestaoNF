import { useRef, useState } from 'react';
import { Navigate } from 'react-router';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, type User } from '../../api/client';
import { WorkspaceLayout } from '../../components/WorkspaceLayout';
import { HelpArticleView } from '../support/SupportHelp';
import { NO_ACCESS_PATH, landingPath } from './screens';
import { anyCompanyCanOpen } from './usePermissions';
import './no-access.css';

/** Spec 8.6: membro sem nenhuma área em nenhuma empresa. A ajuda é genérica; ganhar acesso a uma área em qualquer empresa sai daqui. */
export function NoAccessPage({ user }: { user: User }) {
  const queryClient = useQueryClient();
  const companies = useQuery({ queryKey: ['companies'], queryFn: api.companies });
  const [helpOpen, setHelpOpen] = useState(false);
  const helpButton = useRef<HTMLButtonElement>(null);
  const logout = useMutation({ mutationFn: api.logout, onSuccess: () => { queryClient.clear(); window.location.assign(NO_ACCESS_PATH); } });
  const landing = landingPath(screen => anyCompanyCanOpen(companies.data ?? [], screen));
  if (companies.data && landing !== NO_ACCESS_PATH) return <Navigate to={landing} replace />;
  return <WorkspaceLayout user={user} companies={companies.data} onLogout={() => logout.mutate()} loggingOut={logout.isPending}>
    <main id="workspace-main" className="no-access-main">
      <section className="no-access-card" aria-labelledby="no-access-title">
        <h1 id="no-access-title">Você ainda não tem acesso a nenhuma área</h1>
        <p>Fale com o responsável pela conta para liberar o que você precisa.</p>
        <button ref={helpButton} type="button" className="button button--secondary" aria-expanded={helpOpen} aria-controls="no-access-help" onClick={() => setHelpOpen((open) => !open)}>
          Entenda como funciona o acesso
        </button>
        <div id="no-access-help" className="no-access-help">
          {helpOpen && <HelpArticleView userId={user.id} id="permissoes-e-acesso" onBack={() => { setHelpOpen(false); helpButton.current?.focus(); }} />}
        </div>
      </section>
    </main>
  </WorkspaceLayout>;
}
