import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, ApiError, type CheckoutInput, type PlanView } from '../../api/client';
import { RegistrationDialog } from '../../components/RegistrationDialog';
import { formatTaxId } from '../../utils/format';
import { PixChargePanel } from './PixChargePanel';
import { PayPlanDialog } from './PayPlanDialog';
import { checkoutBodyFor } from './billing-checkout';
import { dayMonth } from './billing-notices';
import { MY_PLANS_TEXT } from './billing-texts';
import './billing.css';

const STANDING_TONE: Record<string, string> = { PAID: 'active', EXEMPT: 'active', PENDING: 'pending', CANCEL_SCHEDULED: 'pending', OVERDUE: 'overdue', BLOCKED: 'overdue', CANCELED: 'inactive' };

export function MyPlansSection() {
  const queryClient = useQueryClient();
  const plans = useQuery({ queryKey: ['billing', 'plans'], queryFn: api.billingPlans });
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [payPlan, setPayPlan] = useState<PlanView | null>(null);
  const [cancelPlan, setCancelPlan] = useState<PlanView | null>(null);
  const [chargeId, setChargeId] = useState<string | null>(null);
  const [last, setLast] = useState<{ plan: PlanView; body: CheckoutInput } | null>(null);
  const refreshPlans = () => queryClient.invalidateQueries({ queryKey: ['billing', 'plans'] });

  const checkout = useMutation({
    mutationFn: ({ body, key }: { body: CheckoutInput; key: string }) => api.billingCheckout(body, key),
    onSuccess: (view) => { queryClient.setQueryData(['billing', 'charge', view.id], view); setChargeId(view.id); void refreshPlans(); },
  });
  const change = useMutation({
    mutationFn: ({ plan, undo }: { plan: PlanView; undo: boolean }) => undo ? api.billingUndoCancel(plan.id, plan.version) : api.billingCancel(plan.id, plan.version),
    onSuccess: () => { setCancelPlan(null); void refreshPlans(); queryClient.invalidateQueries({ queryKey: ['companies'] }); },
  });

  function fail(cause: unknown) {
    setError(cause instanceof Error ? cause.message : MY_PLANS_TEXT.loadError);
    if (cause instanceof ApiError && cause.code === 'VERSION_CONFLICT') void refreshPlans();
  }
  async function generate(plan: PlanView, body: CheckoutInput) {
    setError(''); setBusyId(plan.id); setLast({ plan, body });
    try { await checkout.mutateAsync({ body, key: crypto.randomUUID() }); } catch (cause) { fail(cause); } finally { setBusyId(null); }
  }
  async function toggleCancel(plan: PlanView, undo: boolean) {
    setError(''); setBusyId(plan.id);
    try { await change.mutateAsync({ plan, undo }); } catch (cause) { setCancelPlan(null); fail(cause); } finally { setBusyId(null); }
  }
  const renew = () => { if (last) void generate(last.plan, last.body); };

  return <section className="billing-plans" aria-labelledby="billing-plans-title">
    <h2 id="billing-plans-title">{MY_PLANS_TEXT.title}</h2>
    {error && <div className="notice notice--error" role="alert"><span>{error}</span></div>}
    {plans.isPending && <div className="table-loading" aria-label={MY_PLANS_TEXT.title}><div /><div /></div>}
    {plans.isError && <div className="notice notice--error" role="alert"><span>{MY_PLANS_TEXT.loadError}</span><button type="button" onClick={() => void plans.refetch()}>{MY_PLANS_TEXT.retry}</button></div>}
    {plans.isSuccess && plans.data.length === 0 && <p className="billing-plans__empty">{MY_PLANS_TEXT.empty}</p>}
    {plans.isSuccess && plans.data.length > 0 && <div className="billing-table-scroll"><table className="customers-table billing-table">
      <thead><tr><th>{MY_PLANS_TEXT.columns.company}</th><th>{MY_PLANS_TEXT.columns.standing}</th><th>{MY_PLANS_TEXT.columns.due}</th><th>{MY_PLANS_TEXT.columns.mode}</th><th><span className="sr-only">{MY_PLANS_TEXT.columns.actions}</span></th></tr></thead>
      <tbody>{plans.data.map(plan => {
        const busy = busyId === plan.id;
        const body = checkoutBodyFor(plan);
        return <tr key={plan.id}>
          <td><strong className="billing-table__name">{plan.companyName ?? MY_PLANS_TEXT.noName}</strong>
            <small className="billing-table__sub">{plan.taxId ? formatTaxId(plan.taxId) : MY_PLANS_TEXT.noTaxId}</small>
            {plan.debitDisabledByBank && <small className="billing-table__warn">{MY_PLANS_TEXT.debitDisabledByBank}</small>}</td>
          <td data-label={MY_PLANS_TEXT.columns.standing}><span className={`status-pill status-pill--${STANDING_TONE[plan.standing] ?? 'inactive'}`}><i />{plan.standingLabel}</span></td>
          <td data-label={MY_PLANS_TEXT.columns.due}>{plan.dueDate ? dayMonth(plan.dueDate) : MY_PLANS_TEXT.noDue}</td>
          <td data-label={MY_PLANS_TEXT.columns.mode}>{plan.debitModeLabel}</td>
          <td className="billing-table__actions">
            {plan.actions.pay && <button type="button" className="button button--primary" disabled={busy} onClick={() => setPayPlan(plan)}>{MY_PLANS_TEXT.pay}</button>}
            {plan.standing === 'PENDING' && plan.openCharge === null && body && <button type="button" className="button button--secondary" disabled={busy} onClick={() => void generate(plan, body)}>{MY_PLANS_TEXT.renewPix}</button>}
            {plan.actions.reactivate && body && <button type="button" className="button button--primary" disabled={busy} onClick={() => void generate(plan, body)}>{MY_PLANS_TEXT.reactivate}</button>}
            {plan.actions.cancel && <button type="button" className="button button--secondary" disabled={busy} onClick={() => setCancelPlan(plan)}>{MY_PLANS_TEXT.cancel}</button>}
            {plan.actions.undoCancel && <button type="button" className="button button--secondary" disabled={busy} onClick={() => void toggleCancel(plan, true)}>{MY_PLANS_TEXT.undoCancel}</button>}
          </td>
        </tr>;
      })}</tbody>
    </table></div>}
    {chargeId && <div className="billing-plans__panel"><PixChargePanel chargeId={chargeId} purpose={last && 'taxId' in last.body ? 'create' : 'pay'} onRenew={renew} renewing={checkout.isPending} /></div>}
    {payPlan && <PayPlanDialog planId={payPlan.id} companyName={payPlan.companyName ?? MY_PLANS_TEXT.noName} onClose={() => setPayPlan(null)} />}
    {cancelPlan && <RegistrationDialog eyebrow={MY_PLANS_TEXT.cancelDialog.eyebrow} title={MY_PLANS_TEXT.cancelDialog.title}
      panelClassName="billing-dialog" initialFocus="[data-billing-focus]" dismissDisabled={change.isPending} onClose={() => setCancelPlan(null)}>
      {(requestClose) => <>
        <div className="drawer__body billing-dialog__body"><p className="billing-dialog__text">{cancelPlan.standing === 'OVERDUE' || cancelPlan.standing === 'BLOCKED'
          ? MY_PLANS_TEXT.cancelConfirmNow(cancelPlan.companyName ?? MY_PLANS_TEXT.noName)
          : MY_PLANS_TEXT.cancelConfirm(cancelPlan.companyName ?? MY_PLANS_TEXT.noName, cancelPlan.dueDate ? dayMonth(cancelPlan.dueDate) : MY_PLANS_TEXT.noDue)}</p></div>
        <footer className="drawer__footer billing-dialog__footer">
          <button type="button" className="button button--secondary" data-billing-focus onClick={requestClose} disabled={change.isPending}>{MY_PLANS_TEXT.keepPlan}</button>
          <button type="button" className="button button--danger" disabled={change.isPending} onClick={() => void toggleCancel(cancelPlan, false)}>{MY_PLANS_TEXT.cancel}</button>
        </footer>
      </>}
    </RegistrationDialog>}
  </section>;
}
