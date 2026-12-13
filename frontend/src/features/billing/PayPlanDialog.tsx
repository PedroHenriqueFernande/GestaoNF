import { RegistrationDialog } from '../../components/RegistrationDialog';
import { PayPlanFlow } from './PayPlanFlow';
import { MY_PLANS_TEXT } from './billing-texts';
import './billing.css';

/** Pagamento da mensalidade de um plano em diálogo modal (Meus planos e avisos de vencimento). */
export function PayPlanDialog({ planId, companyName, title, description, eyebrow, onClose }: {
  planId: string; companyName?: string | null; title?: string; description?: string; eyebrow?: string; onClose: () => void;
}) {
  return <RegistrationDialog eyebrow={eyebrow ?? MY_PLANS_TEXT.payDialog.eyebrow} title={title ?? MY_PLANS_TEXT.payDialog.title}
    description={description ?? (companyName ? MY_PLANS_TEXT.payDialog.description(companyName) : undefined)}
    panelClassName="billing-dialog" initialFocus="[data-billing-focus]" onClose={onClose}>
    {() => <div className="drawer__body billing-dialog__body"><div data-billing-focus tabIndex={-1} className="billing-dialog__focus"><PayPlanFlow planId={planId} /></div></div>}
  </RegistrationDialog>;
}
