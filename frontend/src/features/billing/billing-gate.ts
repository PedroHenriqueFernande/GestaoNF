import { ApiError, type Company, type PlanView } from '../../api/client';

export type GateTarget = '/planos' | '/pagamento' | '/empresa' | null;
const SLOT_STANDINGS = new Set(['PAID', 'OVERDUE', 'EXEMPT', 'CANCEL_SCHEDULED']);

/** Spec 16 (E18): com a cobrança desligada o servidor responde 503 BILLING_DISABLED a GET /billing/plans. */
export const isBillingDisabled = (error: unknown) => error instanceof ApiError && error.status === 503 && error.code === 'BILLING_DISABLED';

/** Spec 12.1. `plans` só é consultado quando não há empresa; `undefined` = ainda carregando; 'BILLING_OFF' = cobrança desligada (sem plano para esperar). */
export function billingGate(page: string, companies: readonly Company[], plans: readonly PlanView[] | undefined | 'BILLING_OFF'): GateTarget | 'loading' {
  if (page === 'profile' || page === 'plans' || page === 'payment') return null;
  if (companies.length === 0) {
    if (plans === 'BILLING_OFF') return page === 'company' ? null : '/empresa';
    if (!plans) return 'loading';
    if (plans.some(p => p.standing === 'PENDING')) return '/pagamento';
    if (plans.some(p => p.companyId === null && SLOT_STANDINGS.has(p.standing))) return page === 'company' ? null : '/empresa';
    return '/planos';
  }
  return companies.every(c => c.access === 'LOCKED') ? '/pagamento' : null;
}
