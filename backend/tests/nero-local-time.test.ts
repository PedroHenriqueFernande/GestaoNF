// Conversão local ↔ instante e formatação de horários do Nero (Spec Nero CRM, seção 9).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { BadRequestException } from '@nestjs/common';
import { createTestDatabase } from './helpers/crm-test-env.js';
import type { DbExecutor } from '../src/assistant/db-types.js';
import { localDate } from '../src/assistant/execution-context.js';
import { addMinutes, agendaDays, formatEnd, formatStart, formatWindow, localInstant, localTime, weekdayLong } from '../src/assistant/tools/local-time.js';

let database: Awaited<ReturnType<typeof createTestDatabase>>;
let db: DbExecutor;
beforeAll(async () => { database = await createTestDatabase('nero_time'); db = database.db as unknown as DbExecutor; }, 60_000);
afterAll(async () => { await database?.drop(); });

const SP = 'America/Sao_Paulo';

describe('localInstant', () => {
  it('converte data e hora locais no fuso da empresa', async () => {
    expect((await localInstant(db, '2030-01-15', '10:00', SP)).toISOString()).toBe('2030-01-15T13:00:00.000Z');
  });
  it('respeita horário de verão (America/New_York, 10/03/2030)', async () => {
    expect((await localInstant(db, '2030-03-09', '10:00', 'America/New_York')).toISOString()).toBe('2030-03-09T15:00:00.000Z');
    expect((await localInstant(db, '2030-03-10', '10:00', 'America/New_York')).toISOString()).toBe('2030-03-10T14:00:00.000Z');
  });
});

describe('localInstant: horário inexistente e ambíguo (America/New_York)', () => {
  it('horário inexistente na entrada do horário de verão avança para depois do salto', async () => {
    const instant = await localInstant(db, '2030-03-10', '02:30', 'America/New_York');
    expect(instant.toISOString()).toBe('2030-03-10T07:30:00.000Z');
    expect(formatStart(instant, 'America/New_York')).toBe('dom., 10/03/2030 03:30');
  });
  it('horário ambíguo na saída do horário de verão resolve para a segunda ocorrência (horário padrão)', async () => {
    expect((await localInstant(db, '2030-11-03', '01:30', 'America/New_York')).toISOString()).toBe('2030-11-03T06:30:00.000Z');
  });
});

describe('formatação', () => {
  it('janela no mesmo dia', () => {
    const start = new Date('2030-01-15T13:00:00Z');
    expect(formatWindow(start, addMinutes(start, 60), SP)).toBe('ter., 15/01/2030, 10:00 às 11:00');
    expect(formatStart(start, SP)).toBe('ter., 15/01/2030 10:00');
    expect(formatEnd(start, addMinutes(start, 60), SP)).toBe('11:00');
  });
  it('janela que cruza a meia-noite', () => {
    const start = new Date('2030-01-16T02:30:00Z');
    expect(formatWindow(start, addMinutes(start, 90), SP)).toBe('ter., 15/01/2030, 23:30 até qua., 16/01/2030, 01:00');
    expect(formatEnd(start, addMinutes(start, 90), SP)).toBe('qua., 16/01/2030 01:00');
  });
  it('dia da semana por extenso', () => {
    expect(weekdayLong('2030-01-15')).toBe('terça-feira');
    expect(weekdayLong('2030-01-20')).toBe('domingo');
  });
  it('"hoje" é calculado no fuso da empresa', () => {
    expect(localDate(SP, new Date('2030-01-16T02:30:00Z'))).toBe('2030-01-15');
  });
});

describe('agendaDays', () => {
  it('períodos a partir de uma terça-feira', () => {
    expect(agendaDays('HOJE', null, '2030-01-15')).toEqual({ first: '2030-01-15', afterLast: '2030-01-16', label: '15/01/2030' });
    expect(agendaDays('AMANHA', null, '2030-01-15')).toEqual({ first: '2030-01-16', afterLast: '2030-01-17', label: '16/01/2030' });
    expect(agendaDays('ESTA_SEMANA', null, '2030-01-15')).toEqual({ first: '2030-01-14', afterLast: '2030-01-21', label: '14/01/2030 a 20/01/2030' });
    expect(agendaDays('PROXIMOS_7_DIAS', null, '2030-01-15')).toEqual({ first: '2030-01-15', afterLast: '2030-01-22', label: '15/01/2030 a 21/01/2030' });
    expect(agendaDays('DATA', '2030-02-01', '2030-01-15')).toEqual({ first: '2030-02-01', afterLast: '2030-02-02', label: '01/02/2030' });
  });
  it('semana começa na segunda, inclusive quando hoje é domingo', () => {
    expect(agendaDays('ESTA_SEMANA', null, '2030-01-20').first).toBe('2030-01-14');
  });
  it('DATA sem data é recusado', () => {
    expect(() => agendaDays('DATA', null, '2030-01-15')).toThrow(BadRequestException);
  });
});

describe('localTime', () => {
  it('aceita HH:MM de 00:00 a 23:59', () => {
    expect(localTime.safeParse('00:00').success).toBe(true);
    expect(localTime.safeParse('23:59').success).toBe(true);
    for (const bad of ['24:00', '9:00', '10:60', '10h']) expect(localTime.safeParse(bad).success).toBe(false);
  });
});
