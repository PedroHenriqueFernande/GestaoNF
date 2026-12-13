import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Check, Copy } from 'lucide-react';
import QRCode from 'qrcode';
import { api, type ChargeView } from '../../api/client';
import { PIX_TEXT } from './billing-texts';
import './billing.css';

const POLLING_MS = 3000;
const COPIED_MS = 2000;
const dateFormat = new Intl.DateTimeFormat('pt-BR', { day: '2-digit', month: '2-digit', year: 'numeric', timeZone: 'America/Sao_Paulo' });
/** O Intl separa o símbolo com espaço sem quebra; o texto do alt usa espaço comum (Spec 12.6). */
const money = (cents: number) => (cents / 100).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL', minimumFractionDigits: cents % 100 ? 2 : 0 }).replace(/\u00a0/g, ' ');

/** Dono do único intervalo de 1 s da contagem; sem `countdown`, mostra só a data de validade. */
function QrCountdown({ expiresAt, countdown, onElapsed }: { expiresAt: string; countdown: boolean; onElapsed: () => void }) {
  const target = Date.parse(expiresAt);
  const [now, setNow] = useState(() => Date.now());
  const elapsedRef = useRef(false);
  const onElapsedRef = useRef(onElapsed);
  onElapsedRef.current = onElapsed;
  const remaining = Math.max(0, target - now);
  useEffect(() => {
    if (!countdown) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [countdown]);
  useEffect(() => {
    if (countdown && remaining === 0 && !elapsedRef.current) { elapsedRef.current = true; onElapsedRef.current(); }
  }, [countdown, remaining]);
  if (!countdown) return <p className="pix-panel__expiry">{PIX_TEXT.validUntil(dateFormat.format(target))}</p>;
  const totalSeconds = Math.ceil(remaining / 1000);
  const clock = `${String(Math.floor(totalSeconds / 60)).padStart(2, '0')}:${String(totalSeconds % 60).padStart(2, '0')}`;
  return <p className="pix-panel__expiry">
    <span aria-hidden="true">{PIX_TEXT.expiresIn(clock)}</span>
    <span className="sr-only" aria-live="polite">{PIX_TEXT.expiresInMinutes(Math.max(1, Math.ceil(totalSeconds / 60)))}</span>
  </p>;
}

export function PixChargePanel({ chargeId, purpose, onRenew, renewing }: { chargeId: string; purpose: 'create' | 'pay'; onRenew: () => void; renewing: boolean }) {
  const queryClient = useQueryClient();
  const query = useQuery({
    queryKey: ['billing', 'charge', chargeId],
    queryFn: () => api.billingCharge(chargeId),
    refetchInterval: (q) => (q.state.data?.status === 'PROCESSING' || q.state.data?.status === 'AWAITING_PAYMENT') ? POLLING_MS : false,
    refetchIntervalInBackground: false,
  });
  const charge: ChargeView | undefined = query.data;
  const qr = charge?.qr ?? null;
  const payload = qr?.payload ?? null;
  const [qrImage, setQrImage] = useState('');
  const [qrFailed, setQrFailed] = useState(false);
  const [elapsedFor, setElapsedFor] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [copyFailed, setCopyFailed] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const copiedTimer = useRef<number | undefined>(undefined);
  const doneRef = useRef<HTMLHeadingElement>(null);
  const paidHandled = useRef(false);
  const inputId = `pix-code-${chargeId}`;

  useEffect(() => {
    let alive = true;
    setQrImage(''); setQrFailed(false);
    if (payload) QRCode.toDataURL(payload, { width: 240, margin: 1, errorCorrectionLevel: 'M', color: { dark: '#102a37', light: '#ffffff' } })
      .then((value) => { if (alive) setQrImage(value); }).catch(() => { if (alive) setQrFailed(true); });
    return () => { alive = false; };
  }, [payload]);
  useEffect(() => () => window.clearTimeout(copiedTimer.current), []);

  const status = charge?.status;
  useEffect(() => {
    if (status !== 'PAID' || paidHandled.current) return;
    paidHandled.current = true;
    doneRef.current?.focus();
    void queryClient.invalidateQueries({ queryKey: ['companies'] });
    void queryClient.invalidateQueries({ queryKey: ['billing', 'plans'] });
  }, [status, queryClient]);

  async function copy() {
    if (!payload) return;
    window.clearTimeout(copiedTimer.current);
    try {
      await navigator.clipboard.writeText(payload);
      setCopyFailed(false); setCopied(true);
      copiedTimer.current = window.setTimeout(() => setCopied(false), COPIED_MS);
    } catch {
      inputRef.current?.select();
      setCopyFailed(true);
    }
  }

  const expiredLocally = !!qr && elapsedFor === qr.payload;
  const renewButton = <button type="button" className="button button--primary" onClick={onRenew} disabled={renewing}>{PIX_TEXT.renew}</button>;
  let body;
  if (!charge && query.isError) {
    // Sem dado em cache (por exemplo, painel aberto a partir de plan.openCharge após recarregar): mostra o erro em vez de "Gerando o Pix…" para sempre.
    body = <><p className="pix-panel__status pix-panel__status--bad" role="alert">{query.error.message}</p>
      <button type="button" className="button button--secondary" onClick={() => void query.refetch()} disabled={query.isFetching}>{PIX_TEXT.retry}</button></>;
  } else if (!charge || status === 'PROCESSING' || (status === 'AWAITING_PAYMENT' && !qr)) {
    body = <p className="pix-panel__status pix-panel__status--busy">{PIX_TEXT.generating}</p>;
  } else if (status === 'PAID') {
    const created = purpose === 'create' && charge.companyId !== null;
    body = <div className="pix-panel__done">
      <span className="pix-panel__done-mark" aria-hidden="true"><Check size={26} /></span>
      <h2 ref={doneRef} tabIndex={-1}>{created ? PIX_TEXT.companyCreated : PIX_TEXT.paid}</h2>
      {created && <Link className="button button--primary" to={`/empresa?empresa=${charge.companyId}`}>{PIX_TEXT.completeCompany}</Link>}
    </div>;
  } else if (status === 'REFUNDING' || status === 'REFUNDED') {
    body = <p className="pix-panel__status">{PIX_TEXT.refunded}</p>;
  } else if (status === 'FAILED') {
    body = <><p className="pix-panel__status pix-panel__status--bad">{PIX_TEXT.failed}</p>{renewButton}</>;
  } else if (status === 'EXPIRED' || expiredLocally) {
    body = <><p className="pix-panel__status pix-panel__status--bad">{PIX_TEXT.expired}</p>{renewButton}</>;
  } else if (qr) {
    body = <>
      <p className="pix-panel__status">{PIX_TEXT.scan}</p>
      <div className="pix-panel__qr">
        {qrImage ? <img src={qrImage} width={240} height={240} alt={PIX_TEXT.qrAlt(money(charge.amountCents))} /> : <span className="pix-panel__qr-wait" aria-hidden="true" />}
      </div>
      {qrFailed && <p className="pix-panel__hint">{PIX_TEXT.qrError}</p>}
      <QrCountdown key={qr.payload} expiresAt={qr.expiresAt} countdown={qr.countdown} onElapsed={() => { setElapsedFor(qr.payload); void query.refetch(); }} />
      <div className="pix-panel__copy">
        <label htmlFor={inputId}>{PIX_TEXT.copyLabel}</label>
        <div className="pix-panel__copy-row">
          <input id={inputId} ref={inputRef} readOnly value={qr.payload} onFocus={(event) => event.currentTarget.select()} />
          <button type="button" className="button button--secondary" onClick={() => void copy()}>
            {copied ? <Check size={15} aria-hidden="true" /> : <Copy size={15} aria-hidden="true" />}{copied ? PIX_TEXT.copied : PIX_TEXT.copy}
          </button>
        </div>
        {copyFailed && <p className="pix-panel__hint">{PIX_TEXT.copyFailed}</p>}
      </div>
      <p className="pix-panel__waiting">{PIX_TEXT.waiting}</p>
    </>;
  }
  return <section className="pix-panel"><div aria-live="polite">{body}</div></section>;
}
