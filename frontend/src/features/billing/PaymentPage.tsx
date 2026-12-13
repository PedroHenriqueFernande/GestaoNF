import { useEffect, useRef, useState } from 'react';
import { useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { z } from 'zod';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { RefreshCw } from 'lucide-react';
import { api, type CheckoutInput, type Company, type User } from '../../api/client';
import { WorkspaceLayout } from '../../components/WorkspaceLayout';
import { formatTaxId } from '../../utils/format';
import { isValidCnpj, normalizeTaxId } from '../../utils/tax-id';
import { MyPlansSection } from './MyPlansSection';
import { PixChargePanel } from './PixChargePanel';
import { checkoutBodyFor } from './billing-checkout';
import { isBillingDisabled } from './billing-gate';
import { PAYMENT_TEXT } from './billing-texts';
import './billing.css';

const schema = z.object({
  taxId: z.string().transform(normalizeTaxId).refine(isValidCnpj, PAYMENT_TEXT.invalidTaxId),
  tradeName: z.string().trim().min(1, PAYMENT_TEXT.tradeNameRequired).max(200, PAYMENT_TEXT.tradeNameTooLong),
});
type FormInput = z.input<typeof schema>;
type FormOutput = z.output<typeof schema>;

export function PaymentPage({ user, companies }: { user: User; companies: Company[] }) {
  const queryClient = useQueryClient();
  const logout = useMutation({ mutationFn: api.logout, onSuccess: () => { queryClient.clear(); window.location.assign('/planos'); } });
  const lockedCollaborator = companies.length > 0 && companies.every(c => c.access === 'LOCKED') && !companies.some(c => c.accountOwner);
  const showPlans = companies.length === 0 || companies.some(c => c.accountOwner);
  const plans = useQuery({ queryKey: ['billing', 'plans'], queryFn: api.billingPlans, enabled: !lockedCollaborator });
  const pending = plans.data?.find(plan => plan.standing === 'PENDING');
  const [chargeId, setChargeId] = useState<string | null>(null);
  const [error, setError] = useState('');
  const keyRef = useRef(crypto.randomUUID());
  const lastBody = useRef<string | null>(null);
  const sentBody = useRef<CheckoutInput | null>(null);
  const inFlight = useRef(false);
  const form = useForm<FormInput, unknown, FormOutput>({ resolver: zodResolver(schema), defaultValues: { taxId: '', tradeName: '' } });
  const { errors } = form.formState;

  // O Pix de um plano aguardando pagamento (por exemplo, depois de recarregar) fica no painel até o fim.
  useEffect(() => { if (!chargeId && pending?.openCharge) setChargeId(pending.openCharge.id); }, [chargeId, pending?.openCharge]);

  const checkout = useMutation({
    mutationFn: ({ body, key }: { body: CheckoutInput; key: string }) => api.billingCheckout(body, key),
    onSuccess: (view) => { queryClient.setQueryData(['billing', 'charge', view.id], view); setChargeId(view.id); void queryClient.invalidateQueries({ queryKey: ['billing', 'plans'] }); },
  });
  async function send(body: CheckoutInput) {
    if (inFlight.current) return;
    inFlight.current = true; setError(''); sentBody.current = body;
    try { await checkout.mutateAsync({ body, key: keyRef.current }); } catch (cause) { setError(cause instanceof Error ? cause.message : PAYMENT_TEXT.genericError); } finally { inFlight.current = false; }
  }
  // A chave vale por intenção: só muda quando o corpo muda (ou em "Gerar novo Pix").
  const submit = form.handleSubmit((values) => {
    const body = { taxId: values.taxId, tradeName: values.tradeName };
    const serialized = JSON.stringify(body);
    if (lastBody.current !== serialized) { keyRef.current = crypto.randomUUID(); lastBody.current = serialized; }
    return send(body);
  });
  function renew() {
    const body = sentBody.current ?? (pending ? checkoutBodyFor(pending) : null);
    if (!body) { setError(PAYMENT_TEXT.genericError); return; }
    keyRef.current = crypto.randomUUID();
    lastBody.current = JSON.stringify(body);
    void send(body);
  }

  const billingOff = isBillingDisabled(plans.error);
  const gateLoading = !lockedCollaborator && companies.length === 0 && plans.isPending;
  return <WorkspaceLayout user={user} companies={companies} onboarding={!companies.some(c => c.access !== 'LOCKED')} onLogout={() => logout.mutate()} loggingOut={logout.isPending}>
    <main id="workspace-main" className="billing-main" tabIndex={-1}>
      <h1 className="sr-only">{PAYMENT_TEXT.title}</h1>
      {lockedCollaborator
        ? <section className="billing-card billing-card--locked"><p>{PAYMENT_TEXT.lockedCollaborator}</p></section>
        : gateLoading
          ? <p className="billing-loading" role="status">{PAYMENT_TEXT.loadingPlans}</p>
          : plans.isError && !billingOff && companies.length === 0
            ? <div className="billing-card"><p>{PAYMENT_TEXT.plansError}</p><button type="button" className="button button--primary" onClick={() => void plans.refetch()}><RefreshCw size={16} aria-hidden="true" /> {PAYMENT_TEXT.retry}</button></div>
            : <>
              <section className="billing-card" aria-labelledby="billing-form-title">
                <p className="billing-card__eyebrow">{PAYMENT_TEXT.eyebrow}</p>
                <h2 id="billing-form-title">{PAYMENT_TEXT.formTitle}</h2>
                <form className="billing-form" onSubmit={(event) => { void submit(event); }} noValidate>
                  <div className="field">
                    <label htmlFor="billing-tax-id">{PAYMENT_TEXT.taxIdLabel}</label>
                    <input id="billing-tax-id" inputMode="text" autoComplete="off" placeholder="00.000.000/0000-00" aria-invalid={Boolean(errors.taxId)}
                      aria-describedby={errors.taxId ? 'billing-tax-id-error billing-help' : 'billing-help'}
                      {...form.register('taxId', { onChange: (event) => { form.setValue('taxId', formatTaxId(event.target.value, 'PJ')); } })} />
                    {errors.taxId && <small id="billing-tax-id-error" className="field-error">{errors.taxId.message}</small>}
                  </div>
                  <div className="field">
                    <label htmlFor="billing-trade-name">{PAYMENT_TEXT.tradeNameLabel}</label>
                    <input id="billing-trade-name" autoComplete="organization" maxLength={200} aria-invalid={Boolean(errors.tradeName)}
                      aria-describedby={errors.tradeName ? 'billing-trade-name-error billing-help' : 'billing-help'} {...form.register('tradeName')} />
                    {errors.tradeName && <small id="billing-trade-name-error" className="field-error">{errors.tradeName.message}</small>}
                  </div>
                  <p id="billing-help" className="billing-form__help">{PAYMENT_TEXT.help}</p>
                  {error && <div className="notice notice--error" role="alert"><span>{error}</span></div>}
                  <button type="submit" className="button button--primary billing-form__submit" disabled={checkout.isPending}>{checkout.isPending ? PAYMENT_TEXT.submitting : PAYMENT_TEXT.submit}</button>
                </form>
              </section>
              {chargeId && <div className="billing-card-panel"><PixChargePanel chargeId={chargeId} purpose="create" onRenew={renew} renewing={checkout.isPending} /></div>}
            </>}
      {showPlans && !lockedCollaborator && !gateLoading && !billingOff && <MyPlansSection />}
    </main>
  </WorkspaceLayout>;
}
