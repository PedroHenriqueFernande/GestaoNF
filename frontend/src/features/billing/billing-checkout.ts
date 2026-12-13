import type { CheckoutInput, PlanView } from '../../api/client';

/** Corpo para gerar novo Pix de um plano (Plano 7.4): empresa já criada pelo id; plano sem empresa pelo CNPJ e nome guardados. */
export function checkoutBodyFor(plan: PlanView): CheckoutInput | null {
  if (plan.companyId) return { companyId: plan.companyId };
  return plan.taxId && plan.companyName ? { taxId: plan.taxId, tradeName: plan.companyName } : null;
}
