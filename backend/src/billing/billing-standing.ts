/**
 * Situação exibida de um plano (Spec Planos e Cobrança, seção 5). Função pura: o frontend só renderiza o resultado.
 * O acesso daqui é o mesmo do predicado SQL companyOperational (account-policy.ts), garantido pelo teste de equivalência.
 */
import { cancelEndsAt, daysBetween, overdueFrom, todayInSaoPaulo, type LocalDate } from './billing-calendar.js';

export type PlanState = 'PENDING' | 'ACTIVE' | 'EXEMPT' | 'CANCELED' | 'EXPIRED';
export type DebitMode = 'AUTOMATIC' | 'MANUAL';
export type Standing = 'PENDING' | 'PAID' | 'OVERDUE' | 'BLOCKED' | 'CANCEL_SCHEDULED' | 'CANCELED' | 'EXEMPT';
export type CompanyAccess = 'OPERATIONAL' | 'READ_ONLY';
export type NoticeKind = 'UPCOMING_AUTO' | 'UPCOMING_MANUAL' | 'DUE_TODAY_MANUAL' | 'OVERDUE' | 'OVERDUE_LAST_DAY' | 'BLOCKED' | 'CANCELED_READONLY';

export type PlanSnapshot = {
  state: PlanState;
  debitMode: DebitMode;
  paidThroughDate: LocalDate | null;
  currentDueDate: LocalDate | null;
  accessUntil: Date | null;
  endsAt: Date | null;
  cancelRequestedAt: Date | null;
};

export type PlanStandingView = {
  standing: Standing;
  access: CompanyAccess;
  label: string;
  noticeKind: NoticeKind | null;
  dueDate: LocalDate | null;
  daysUntilDue: number | null;
};

const OPERATIONAL: ReadonlySet<Standing> = new Set(['PAID', 'OVERDUE', 'CANCEL_SCHEDULED', 'EXEMPT']);
const LABELS: Record<Exclude<Standing, 'CANCEL_SCHEDULED'>, string> = {
  PENDING: 'Aguardando pagamento', PAID: 'Pago', OVERDUE: 'Atrasado', BLOCKED: 'Bloqueado', CANCELED: 'Cancelado', EXEMPT: 'Liberado',
};

const ddmm = (date: LocalDate) => `${date.slice(8, 10)}/${date.slice(5, 7)}`;

function required<T>(value: T | null, field: string): T {
  if (value === null) throw new Error(`Plano ACTIVE sem ${field}`);
  return value;
}

export function planStanding(plan: PlanSnapshot, now: Date): PlanStandingView {
  const today = todayInSaoPaulo(now);
  const view = (standing: Standing, noticeKind: NoticeKind | null, due: LocalDate | null): PlanStandingView => ({
    standing,
    access: OPERATIONAL.has(standing) ? 'OPERATIONAL' : 'READ_ONLY',
    label: standing === 'CANCEL_SCHEDULED' ? `Cancelado · acesso até ${ddmm(required(due, 'current_due_date'))}` : LABELS[standing],
    noticeKind,
    dueDate: due,
    daysUntilDue: due === null ? null : daysBetween(today, due),
  });

  if (plan.state === 'EXEMPT') return view('EXEMPT', null, null);
  if (plan.state === 'PENDING') return view('PENDING', null, null);
  if (plan.state === 'CANCELED' || plan.state === 'EXPIRED') return view('CANCELED', 'CANCELED_READONLY', null);

  const due = required(plan.currentDueDate, 'current_due_date');
  const paidThrough = required(plan.paidThroughDate, 'paid_through_date');
  const accessEnd = required(plan.accessUntil, 'access_until');

  if (plan.endsAt && now >= plan.endsAt) return view('CANCELED', 'CANCELED_READONLY', due);
  // Spec 11.1 é a fonte do acesso: ends_at futuro só conta no pedido do titular; o resto sai das datas.
  if (plan.endsAt && plan.cancelRequestedAt && now < accessEnd) return view('CANCEL_SCHEDULED', null, due);
  if (now >= accessEnd) return view('BLOCKED', 'BLOCKED', due);
  if (now >= overdueFrom(paidThrough)) {
    return view('OVERDUE', daysBetween(paidThrough, today) >= 5 ? 'OVERDUE_LAST_DAY' : 'OVERDUE', due);
  }
  const daysLeft = daysBetween(today, due);
  const automatic = plan.debitMode === 'AUTOMATIC';
  if (daysLeft >= 1 && daysLeft <= 3) return view('PAID', automatic ? 'UPCOMING_AUTO' : 'UPCOMING_MANUAL', due);
  if (daysLeft === 0 && !automatic) return view('PAID', 'DUE_TODAY_MANUAL', due);
  return view('PAID', null, due);
}

/** RN-23: acesso da empresa pelos planos dela. Sem plano, a empresa é inacessível (null). */
export function companyAccess(plans: readonly PlanSnapshot[], now: Date): CompanyAccess | null {
  // Spec 11.1: plano EXPIRED não torna a empresa legível.
  const counted = plans.filter(plan => plan.state !== 'EXPIRED');
  if (counted.length === 0) return null;
  return counted.some(plan => planStanding(plan, now).access === 'OPERATIONAL') ? 'OPERATIONAL' : 'READ_ONLY';
}

/** Spec 8: período em reserva (já teve AUTOMATIC ou FALLBACK e não tem instrução viva; Spec 6) é Pix manual para aviso e "Pagar agora". O acesso não depende disso. */
export const periodDebitMode = (debitMode: DebitMode, manualPeriod: boolean): DebitMode => (manualPeriod ? 'MANUAL' : debitMode);

/**
 * RN-14: no Pix manual, a partir de D-3 e em qualquer atraso; no débito automático, só depois de uma recusa e a partir de D+1.
 * Plano pendente pode gerar outro QR do 1º pagamento.
 */
export function payNowAllowed(view: PlanStandingView, debitMode: DebitMode, automaticRefused: boolean): boolean {
  if (view.standing === 'PENDING') return true;
  if (!['PAID', 'OVERDUE', 'BLOCKED'].includes(view.standing)) return false;
  // N2: o Asaas bloqueia outro meio de pagamento das 22h de D-1 até o fim de D, então o botão só volta a partir de D+1.
  if (debitMode === 'AUTOMATIC') return automaticRefused && view.daysUntilDue !== null && view.daysUntilDue < 0;
  return view.standing !== 'PAID' || (view.daysUntilDue !== null && view.daysUntilDue <= 3);
}

/** RN-17: fim do acesso do cancelamento pedido pelo titular. Em dia, até o fim de D; em atraso ou bloqueado, na hora. Lugar único (cancelar e RN-28). */
export function titularCancelEndsAt(plan: PlanSnapshot, now: Date): Date {
  const standing = planStanding({ ...plan, endsAt: null, cancelRequestedAt: null }, now).standing;
  return standing === 'PAID' ? cancelEndsAt(required(plan.currentDueDate, 'current_due_date')) : now;
}
