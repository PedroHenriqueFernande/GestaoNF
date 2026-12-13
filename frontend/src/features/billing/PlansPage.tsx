import { Link } from 'react-router';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Check } from 'lucide-react';
import { api, type Company, type User } from '../../api/client';
import { WorkspaceLayout } from '../../components/WorkspaceLayout';
import { PLANS_TEXT } from './billing-texts';
import './billing.css';

export function PlansPage({ user, companies }: { user: User; companies: Company[] }) {
  const queryClient = useQueryClient();
  const logout = useMutation({ mutationFn: api.logout, onSuccess: () => { queryClient.clear(); window.location.assign('/planos'); } });
  return <WorkspaceLayout user={user} companies={companies} onboarding={!companies.some(c => c.access !== 'LOCKED')} onLogout={() => logout.mutate()} loggingOut={logout.isPending}>
    <main id="workspace-main" className="billing-main" tabIndex={-1}>
      <section className="billing-offer" aria-labelledby="billing-offer-title">
        <p className="billing-offer__eyebrow">{PLANS_TEXT.eyebrow}</p>
        <h1 id="billing-offer-title">{PLANS_TEXT.title}</h1>
        <p className="billing-offer__price"><strong>{PLANS_TEXT.price}</strong><span>{PLANS_TEXT.priceSuffix}</span></p>
        <p className="billing-offer__subtitle">{PLANS_TEXT.subtitle}</p>
        <ul className="billing-offer__items">
          {PLANS_TEXT.items.map(item => <li key={item}><Check size={16} aria-hidden="true" />{item}</li>)}
        </ul>
        <Link className="button button--primary billing-offer__cta" to="/pagamento">{PLANS_TEXT.contract}</Link>
      </section>
    </main>
  </WorkspaceLayout>;
}
