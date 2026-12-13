/**
 * Calendário da cobrança (Spec Planos e Cobrança, seção 5). Fonte única de datas do billing: funções puras no fuso
 * America/Sao_Paulo, sem getters locais de Date (o resultado não depende do fuso do servidor).
 */
export const BILLING_TIMEZONE = 'America/Sao_Paulo';
/** Data civil 'AAAA-MM-DD' em SP. Comparável como texto. */
export type LocalDate = string;

const DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;
const DAY_MS = 86_400_000;
const spFormat = new Intl.DateTimeFormat('en-CA', {
  timeZone: BILLING_TIMEZONE, year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
});

function parse(date: LocalDate): [number, number, number] {
  const match = DATE_PATTERN.exec(date);
  if (!match) throw new Error(`Data inválida: ${date}`);
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > lastDayOfMonth(year, month)) throw new Error(`Data inválida: ${date}`);
  return [year, month, day];
}

function format(year: number, month: number, day: number): LocalDate {
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

function spParts(instant: Date) {
  const parts = Object.fromEntries(spFormat.formatToParts(instant).map(part => [part.type, part.value]));
  return { year: Number(parts.year), month: Number(parts.month), day: Number(parts.day), hour: Number(parts.hour), minute: Number(parts.minute), second: Number(parts.second) };
}

function lastDayOfMonth(year: number, month: number) {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

export function todayInSaoPaulo(now: Date): LocalDate {
  const parts = spParts(now);
  return format(parts.year, parts.month, parts.day);
}

export function anchorDayOf(date: LocalDate): number {
  return parse(date)[2];
}

export function addDays(date: LocalDate, days: number): LocalDate {
  const [year, month, day] = parse(date);
  const moved = new Date(Date.UTC(year, month - 1, day + days));
  return format(moved.getUTCFullYear(), moved.getUTCMonth() + 1, moved.getUTCDate());
}

/** Dias corridos de `from` até `to` (negativo se `to` é anterior). */
export function daysBetween(from: LocalDate, to: LocalDate): number {
  const [y1, m1, d1] = parse(from);
  const [y2, m2, d2] = parse(to);
  return Math.round((Date.UTC(y2, m2 - 1, d2) - Date.UTC(y1, m1 - 1, d1)) / DAY_MS);
}

/** RN-09: vencimento no dia âncora; em meses sem esse dia, o último dia do mês. */
export function dueDate(anchorDay: number, year: number, month: number): LocalDate {
  if (!Number.isInteger(year) || !Number.isInteger(month) || month < 1 || month > 12) throw new Error(`Mês inválido: ${year}-${month}`);
  if (!Number.isInteger(anchorDay) || anchorDay < 1 || anchorDay > 31) throw new Error(`Dia âncora inválido: ${anchorDay}`);
  return format(year, month, Math.min(anchorDay, lastDayOfMonth(year, month)));
}

/** Primeiro vencimento estritamente posterior a `date`. */
export function nextDueAfter(anchorDay: number, date: LocalDate): LocalDate {
  const [year, month] = parse(date);
  const sameMonth = dueDate(anchorDay, year, month);
  if (sameMonth > date) return sameMonth;
  return month === 12 ? dueDate(anchorDay, year + 1, 1) : dueDate(anchorDay, year, month + 1);
}

/**
 * Primeiro instante de `date` em SP (00:00). Duas passadas acertam o deslocamento. Se SP voltar a ter horário de verão
 * e a meia-noite não existir (relógio pula de 00:00 para 01:00), o resultado cai no dia anterior; nesse caso a busca
 * binária devolve o primeiro instante que já pertence ao dia.
 */
export function startOfDaySP(date: LocalDate): Date {
  const [year, month, day] = parse(date);
  const wall = Date.UTC(year, month - 1, day);
  let instant = wall;
  for (let pass = 0; pass < 2; pass += 1) {
    const parts = spParts(new Date(instant));
    const offset = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second) - instant;
    instant = wall - offset;
  }
  if (todayInSaoPaulo(new Date(instant)) >= date) return new Date(instant);
  let low = instant;
  let high = instant + DAY_MS;
  while (high - low > 1) {
    const middle = low + Math.floor((high - low) / 2);
    if (todayInSaoPaulo(new Date(middle)) >= date) high = middle;
    else low = middle;
  }
  return new Date(high);
}

/** RN-10: só leitura a partir de D+6, 00:00. */
export const accessUntil = (paidThroughDate: LocalDate) => startOfDaySP(addDays(paidThroughDate, 6));
/** RN-10: atrasado a partir de D+1, 00:00. */
export const overdueFrom = (due: LocalDate) => startOfDaySP(addDays(due, 1));
/** RN-17: cancelamento pedido com o plano em dia vale até o fim de D. */
export const cancelEndsAt = (due: LocalDate) => startOfDaySP(addDays(due, 1));
/** RN-13: cancelamento automático em D2+6, 00:00. */
export const autoCancelAt = (secondDueDate: LocalDate) => startOfDaySP(addDays(secondDueDate, 6));
/** RN-15: reintentos em D+1, D+3 e D+5. */
export const retryDates = (due: LocalDate): [LocalDate, LocalDate, LocalDate] => [addDays(due, 1), addDays(due, 3), addDays(due, 5)];
/** RN-15: a instrução é criada 7 dias corridos antes de D. */
export const instructionCreationDate = (due: LocalDate) => addDays(due, -7);

/** Spec 6, regra 2: mês aberto na data do pagamento. Antes do vencimento seguinte ao da cobrança, é o período dela; depois, o vencimento mais recente até a data do pagamento. */
export function creditedPeriod(anchorDay: number, chargePeriod: LocalDate, paymentDate: LocalDate): LocalDate {
  let period = chargePeriod;
  for (let next = nextDueAfter(anchorDay, period); next <= paymentDate; next = nextDueAfter(anchorDay, period)) period = next;
  return period;
}
