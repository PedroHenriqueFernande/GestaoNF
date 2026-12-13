import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { X } from 'lucide-react';
import type { Company } from '../../api/client';
import { RegistrationDialog } from '../../components/RegistrationDialog';
import { PayPlanDialog } from './PayPlanDialog';
import { PayPlanFlow } from './PayPlanFlow';
import { dismiss, isDismissed } from './billing-dismissals';
import { CONTACT_OWNER, pickBillingNotices, type BillingNotice } from './billing-notices';
import { NOTICE_TEXT } from './billing-texts';
import './billing.css';

/** Área de pagamento dentro do modal: recebe o foco ao montar e o mantém no próprio diálogo. */
function PayStage({ planId }: { planId: string }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => { ref.current?.focus({ preventScroll: true }); }, []);
  return <div ref={ref} data-billing-focus tabIndex={-1} className="billing-dialog__focus"><PayPlanFlow planId={planId} /></div>;
}

/** Spec 12.2 e 12.4: um banner (dispensável, volta na próxima sessão) e um modal (uma vez por sessão), por prioridade entre as empresas. */
const COMPACT_QUERY = '(max-width: 720px)';

/** Até 720 px o header não comporta o texto: o banner vai para a faixa abaixo dele, onde pode quebrar linha. */
function useCompact() {
  const [compact, setCompact] = useState(() => window.matchMedia(COMPACT_QUERY).matches);
  useEffect(() => {
    const query = window.matchMedia(COMPACT_QUERY);
    const update = () => setCompact(query.matches);
    query.addEventListener('change', update);
    return () => query.removeEventListener('change', update);
  }, []);
  return compact;
}

export function BillingNotices({ companies, slot, compactSlot }: { companies: Company[]; slot: HTMLElement | null; compactSlot: HTMLElement | null }) {
  const compact = useCompact();
  const target = compact ? compactSlot : slot;
  const picked = useMemo(() => pickBillingNotices(companies), [companies]);
  const [, setVersion] = useState(0);
  const [openModal, setOpenModal] = useState<BillingNotice | null>(null);
  const [paying, setPaying] = useState(false);
  const [bannerPayPlan, setBannerPayPlan] = useState<string | null>(null);

  const modalKey = picked.modal?.dismissKey;
  useEffect(() => {
    const modal = picked.modal;
    if (!modal || isDismissed(modal.dismissKey)) return;
    dismiss(modal.dismissKey); // RN-24: o modal conta como visto ao abrir.
    setPaying(false);
    setOpenModal(modal);
    // O aviso é decidido pela chave; recalcular com a mesma chave não reabre o modal.
  }, [modalKey]);

  const banner = picked.banner && !isDismissed(picked.banner.dismissKey) ? picked.banner : null;
  const bannerNode = banner && <div className={`billing-banner billing-banner--${banner.tone}`} role="status">
    <span className="billing-banner__text" title={banner.title}>{banner.title}</span>
    {banner.contactOwner && <span className="billing-banner__contact">{CONTACT_OWNER}</span>}
    {banner.payPlanId && <button type="button" className="button button--primary billing-banner__pay" onClick={() => setBannerPayPlan(banner.payPlanId)}>{NOTICE_TEXT.pay}</button>}
    <button type="button" className="billing-banner__close" aria-label={NOTICE_TEXT.closeNotice} data-workspace-close
      onClick={() => { dismiss(banner.dismissKey); setVersion(value => value + 1); }}><X size={16} aria-hidden="true" /></button>
  </div>;

  return <>
    {bannerNode && (target ? createPortal(bannerNode, target) : bannerNode)}
    {bannerPayPlan && <PayPlanDialog planId={bannerPayPlan} onClose={() => setBannerPayPlan(null)} />}
    {openModal && <RegistrationDialog eyebrow={NOTICE_TEXT.modalEyebrow} title={openModal.title} description={openModal.detail ?? undefined}
      panelClassName="billing-dialog" initialFocus="[data-billing-focus]" onClose={() => setOpenModal(null)}>
      {(requestClose) => <div className="drawer__body billing-dialog__body">
        {openModal.payPlanId
          ? (openModal.kind === 'DUE_TODAY_MANUAL' || paying)
            ? <PayStage planId={openModal.payPlanId} />
            : <button type="button" className="button button--primary" data-billing-focus onClick={() => setPaying(true)}>{NOTICE_TEXT.pay}</button>
          : <>
            {openModal.contactOwner && <p className="billing-dialog__text">{CONTACT_OWNER}</p>}
            <button type="button" className="button button--primary" data-billing-focus onClick={requestClose}>{NOTICE_TEXT.understood}</button>
          </>}
      </div>}
    </RegistrationDialog>}
  </>;
}
