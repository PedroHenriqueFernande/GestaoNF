import { useEffect, useRef, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { api } from '../../api/client';
import { PixChargePanel } from './PixChargePanel';
import { PIX_TEXT } from './billing-texts';

/** Gera a cobrança Pix de um plano existente. A chave de idempotência vale por intenção; só "Gerar novo Pix" a troca. */
export function PayPlanFlow({ planId }: { planId: string }) {
  const queryClient = useQueryClient();
  const key = useRef(crypto.randomUUID());
  const startedRef = useRef(false);
  const [chargeId, setChargeId] = useState<string | null>(null);
  const pay = useMutation({
    mutationFn: () => api.billingPay(planId, key.current),
    onSuccess: (view) => { queryClient.setQueryData(['billing', 'charge', view.id], view); setChargeId(view.id); },
  });
  useEffect(() => {
    if (startedRef.current) return;
    startedRef.current = true;
    pay.mutate();
  }, [pay]);
  const renew = () => { key.current = crypto.randomUUID(); pay.mutate(); };
  return <>
    {pay.isError && <div className="notice notice--error" role="alert">
      <span>{pay.error.message}</span>
      <button type="button" onClick={() => pay.mutate()} disabled={pay.isPending}>{PIX_TEXT.retry}</button>
    </div>}
    {chargeId
      ? <PixChargePanel chargeId={chargeId} purpose="pay" onRenew={renew} renewing={pay.isPending} />
      : !pay.isError && <section className="pix-panel"><div aria-live="polite"><p className="pix-panel__status pix-panel__status--busy">{PIX_TEXT.generating}</p></div></section>}
  </>;
}
