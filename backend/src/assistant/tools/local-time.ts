import { BadRequestException } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import type { DbExecutor } from '../db-types.js';
import { brDate } from '../nero-format.js';

/** Horário local HH:MM (00:00 a 23:59). */
export const localTime = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'use HH:MM');

const WEEKDAY_SHORT = ['dom.', 'seg.', 'ter.', 'qua.', 'qui.', 'sex.', 'sáb.'];
const WEEKDAY_LONG = ['domingo', 'segunda-feira', 'terça-feira', 'quarta-feira', 'quinta-feira', 'sexta-feira', 'sábado'];
const weekdayIndex = (isoDate: string) => new Date(`${isoDate}T12:00:00Z`).getUTCDay();

/** Soma dias a uma data de calendário (AAAA-MM-DD), sem fuso. */
export function addDays(isoDate: string, days: number) {
  const [year, month, day] = isoDate.split('-').map(Number);
  return new Date(Date.UTC(year, month - 1, day + days)).toISOString().slice(0, 10);
}
export const addMinutes = (instant: Date, minutes: number) => new Date(instant.getTime() + minutes * 60_000);
export const weekdayLong = (isoDate: string) => WEEKDAY_LONG[weekdayIndex(isoDate)];
/** "ter., 15/01/2030". */
export const formatDay = (isoDate: string) => `${WEEKDAY_SHORT[weekdayIndex(isoDate)]}, ${brDate(isoDate)}`;

/**
 * Instante de uma data e hora locais no fuso da empresa. É a única conversão local → UTC do Nero:
 * o PostgreSQL resolve o fuso IANA e o horário de verão.
 */
export async function localInstant(db: DbExecutor, date: string, time: string, timezone: string): Promise<Date> {
  const rows = await db.execute<{ instant: Date | string }>(sql`select ((${date}::date + ${time}::time) at time zone ${timezone}) as instant`);
  const value = rows[0]?.instant;
  if (!value) throw new BadRequestException('Data ou horário inválido');
  return new Date(value);
}

/** Data (AAAA-MM-DD) e hora (HH:MM) de um instante no fuso informado. */
export function localParts(instant: Date, timezone: string) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(instant).map((part) => [part.type, part.value]));
  return { date: `${parts.year}-${parts.month}-${parts.day}`, time: `${parts.hour}:${parts.minute}` };
}

/** "ter., 15/01/2030, 10:00 às 11:00"; se terminar noutro dia, "ter., 15/01/2030, 23:30 até qua., 16/01/2030, 01:00". */
export function formatWindow(start: Date, end: Date, timezone: string) {
  const a = localParts(start, timezone), b = localParts(end, timezone);
  return a.date === b.date ? `${formatDay(a.date)}, ${a.time} às ${b.time}` : `${formatDay(a.date)}, ${a.time} até ${formatDay(b.date)}, ${b.time}`;
}
/** "ter., 15/01/2030 10:00". */
export function formatStart(instant: Date, timezone: string) {
  const p = localParts(instant, timezone);
  return `${formatDay(p.date)} ${p.time}`;
}
/** "11:00" no mesmo dia do início; senão "qua., 16/01/2030 01:00". */
export function formatEnd(start: Date, end: Date, timezone: string) {
  const a = localParts(start, timezone), b = localParts(end, timezone);
  return a.date === b.date ? b.time : `${formatDay(b.date)} ${b.time}`;
}

export const AGENDA_PERIODS = ['HOJE', 'AMANHA', 'ESTA_SEMANA', 'PROXIMOS_7_DIAS', 'DATA'] as const;
export type AgendaPeriod = typeof AGENDA_PERIODS[number];

/** Dias de calendário de um período da agenda: do primeiro dia até o dia seguinte ao último (exclusivo). */
export function agendaDays(periodo: AgendaPeriod, data: string | null, today: string): { first: string; afterLast: string; label: string } {
  const range = (first: string, days: number) => {
    const last = addDays(first, days - 1);
    return { first, afterLast: addDays(first, days), label: days === 1 ? brDate(first) : `${brDate(first)} a ${brDate(last)}` };
  };
  switch (periodo) {
    case 'HOJE': return range(today, 1);
    case 'AMANHA': return range(addDays(today, 1), 1);
    case 'ESTA_SEMANA': return range(addDays(today, -((weekdayIndex(today) + 6) % 7)), 7);
    case 'PROXIMOS_7_DIAS': return range(today, 7);
    case 'DATA':
      if (!data) throw new BadRequestException('Informe a data da agenda no formato AAAA-MM-DD');
      return range(data, 1);
  }
}
