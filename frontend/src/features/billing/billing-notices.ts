import type { Company, CompanyBilling, NoticeKind } from '../../api/client';
import { NOTICE_TEXT } from './billing-texts';

/** Spec 12.2: prioridade única entre empresas. */
export const NOTICE_PRIORITY: readonly NoticeKind[] = ['BLOCKED', 'OVERDUE_LAST_DAY', 'OVERDUE', 'DUE_TODAY_MANUAL', 'UPCOMING_MANUAL', 'UPCOMING_AUTO'];
const MODAL_KINDS: ReadonlySet<NoticeKind> = new Set(['BLOCKED', 'OVERDUE_LAST_DAY', 'DUE_TODAY_MANUAL']);
export const CONTACT_OWNER = NOTICE_TEXT.contactOwner;

export type BillingNotice = { surface: 'banner' | 'modal'; kind: NoticeKind; title: string; detail: string | null;
  tone: 'info' | 'warning' | 'danger'; payPlanId: string | null; contactOwner: boolean; dismissKey: string };
type Candidate = Company & { billing: CompanyBilling & { noticeKind: NoticeKind } };

export const dayMonth = (date: string) => `${date.slice(8, 10)}/${date.slice(5, 7)}`;
const subject = (list: Candidate[]) => list.length > 1 ? `${list[0].tradeName} e mais ${list.length - 1}` : list[0].tradeName;

function texts(kind: NoticeKind, list: Candidate[]): Pick<BillingNotice, 'title' | 'detail' | 'tone'> {
  const { dueDate, daysUntilDue } = list[0].billing;
  const due = dueDate ? dayMonth(dueDate) : '';
  switch (kind) {
    case 'UPCOMING_AUTO': return { title: NOTICE_TEXT.upcomingAuto(due), detail: null, tone: 'info' };
    case 'UPCOMING_MANUAL': return { title: NOTICE_TEXT.upcomingManual(daysUntilDue ?? 1), detail: null, tone: 'info' };
    case 'DUE_TODAY_MANUAL': return { title: NOTICE_TEXT.dueToday, detail: NOTICE_TEXT.dueTodayDetail(subject(list)), tone: 'warning' };
    case 'OVERDUE': return { title: NOTICE_TEXT.overdue(subject(list), due), detail: null, tone: 'warning' };
    case 'OVERDUE_LAST_DAY': return { title: NOTICE_TEXT.notRecognized(subject(list)), detail: NOTICE_TEXT.blockedTomorrow, tone: 'danger' };
    default: return { title: NOTICE_TEXT.notRecognized(subject(list)), detail: null, tone: 'danger' };
  }
}

/** RN-24: um banner e um modal por vez; CANCELED_READONLY só tem a faixa (ReadOnlyCompanyBar); LOCKED vai para /pagamento. */
export function pickBillingNotices(companies: readonly Company[]): { banner: BillingNotice | null; modal: BillingNotice | null } {
  const candidates = companies
    .filter((c): c is Candidate => c.access !== 'LOCKED' && !!c.billing?.noticeKind && c.billing.noticeKind !== 'CANCELED_READONLY')
    .sort((a, b) => (a.billing.dueDate ?? '').localeCompare(b.billing.dueDate ?? '') || a.tradeName.localeCompare(b.tradeName, 'pt-BR'));
  const build = (surface: BillingNotice['surface']): BillingNotice | null => {
    for (const kind of NOTICE_PRIORITY) {
      if (MODAL_KINDS.has(kind) !== (surface === 'modal')) continue;
      const list = candidates.filter(c => c.billing.noticeKind === kind);
      if (!list.length) continue;
      const first = list[0];
      return { surface, kind, ...texts(kind, list), payPlanId: first.billing.payableByMe ? first.billing.planId : null,
        contactOwner: !first.accountOwner, dismissKey: `billing.${surface}.${first.billing.planId}.${first.billing.dueDate ?? '-'}.${kind}` };
    }
    return null;
  };
  return { banner: build('banner'), modal: build('modal') };
}

/** Spec 12.2 / 12.6: ids das empresas só em leitura, para esmaecer as linhas de listas consolidadas. */
export const readOnlyIds = (companies?: readonly Company[]) => new Set((companies ?? []).filter(c => c.access === 'READ_ONLY').map(c => c.id));
