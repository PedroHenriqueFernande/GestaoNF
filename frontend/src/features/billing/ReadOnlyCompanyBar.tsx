import { Link } from 'react-router';
import type { Company } from '../../api/client';
import { CONTACT_OWNER } from './billing-notices';
import { NOTICE_TEXT } from './billing-texts';
import './billing.css';

/** RN-24: faixa persistente enquanto houver empresa só em leitura. Texto estático (sem role vivo), para não repetir anúncios. */
export function ReadOnlyCompanyBar({ companies }: { companies: readonly Company[] }) {
  const readOnly = companies.filter(c => c.access === 'READ_ONLY').sort((a, b) => a.tradeName.localeCompare(b.tradeName, 'pt-BR'));
  if (readOnly.length === 0) return null;
  const subject = readOnly.length > 1 ? `${readOnly[0].tradeName} e mais ${readOnly.length - 1}` : readOnly[0].tradeName;
  return <div className="billing-readonly-bar">
    <span>{NOTICE_TEXT.notRecognized(subject)}</span>
    {readOnly.some(c => c.accountOwner) ? <Link to="/pagamento">{NOTICE_TEXT.regularize}</Link> : <span>{CONTACT_OWNER}</span>}
  </div>;
}
