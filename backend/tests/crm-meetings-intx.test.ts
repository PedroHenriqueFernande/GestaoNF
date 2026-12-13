// Caracterização do MeetingsService, INV-1 (ensaio não grava) e ator NERO na captação (Spec Nero CRM, seção 7).
import { companyContext, withContext, type InContext } from './rls/context-kit.js';
import 'reflect-metadata';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { HttpException, type INestApplicationContext } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { and, asc, eq } from 'drizzle-orm';
import * as s from '@gestaonf/database/schema';
import { createContext, createTestDatabase, seedCompany, type TestDb } from './helpers/crm-test-env.js';
import { CrmModule } from '../src/crm/crm.module.js';
import { LeadCaptureService } from '../src/crm/lead-capture.service.js';
import { MeetingsService } from '../src/crm/meetings.service.js';
import type { CrmTx } from '../src/crm/crm-normalization.js';
import { createLeadSchema } from '../src/crm/crm.schemas.js';
import { createMeetingSchema, meetingStatusSchema, rescheduleMeetingSchema } from '../src/crm/meeting.schemas.js';

let database: Awaited<ReturnType<typeof createTestDatabase>>;
let db: TestDb;
let app: INestApplicationContext;
let meetings: InContext<MeetingsService>;
let leads: InContext<LeadCaptureService>;
let seed: Awaited<ReturnType<typeof seedCompany>>;
const ctx = () => ({ userId: seed.ownerId, companyId: seed.companyId });

beforeAll(async () => {
  vi.stubEnv('JWT_SECRET', 'crm-meetings-intx-isolated-secret-with-32-chars');
  database = await createTestDatabase('crm_meetings');
  db = database.db;
  await database.migrate();
  app = await createContext(db, CrmModule);
  // Chamada direta ao domínio sem o guard: contexto da empresa e do usuário, como a rota HTTP faria (Spec RLS 00, R23).
  const inCompany = () => companyContext(seed.companyId, seed.ownerId);
  meetings = withContext(app.get(MeetingsService), inCompany);
  leads = withContext(app.get(LeadCaptureService), inCompany);
}, 60_000);

afterAll(async () => {
  await app?.close();
  await database?.drop();
  vi.unstubAllEnvs();
});

beforeEach(async () => { seed = await seedCompany(db); });

const at = (hour: string, day = '15') => `2030-01-${day}T${hour}:00-03:00`;
async function newLead(name = 'Maria Souza') {
  return leads.create(ctx(), createLeadSchema.parse({ lead: { name } }), randomUUID());
}
function meetingInput(contactId: string, opportunityId: string | null, start = '10:00', end = '11:00', allowConflict = false) {
  return createMeetingSchema.parse({ contactId, opportunityId, startsAt: at(start), endsAt: at(end), reminderMinutes: [30], allowConflict });
}
async function meetingRow(id: string) {
  const [row] = await db.select().from(s.crmMeetings).where(eq(s.crmMeetings.id, id));
  return row;
}
async function occurrences(meetingId: string) {
  return db.select().from(s.crmMeetingReminderOccurrences).where(eq(s.crmMeetingReminderOccurrences.meetingId, meetingId)).orderBy(asc(s.crmMeetingReminderOccurrences.scheduleRevision));
}
async function failure(promise: Promise<unknown>) {
  try { await promise; } catch (error) {
    if (error instanceof HttpException) return { status: error.getStatus(), body: error.getResponse() as Record<string, unknown> };
    throw error;
  }
  throw new Error('Esperava uma exceção HTTP');
}

describe('caracterização: create', () => {
  it('cria reunião agendada, evento, atividade de usuário, lembrete e qualifica a negociação', async () => {
    const lead = await newLead();
    const result = await meetings.create(ctx(), meetingInput(lead.leadId, lead.opportunityId), randomUUID());
    expect(result).toMatchObject({ conflicts: [], opportunityQualified: true });
    const meeting = await meetingRow(String(result.meetingId));
    expect(meeting).toMatchObject({ status: 'SCHEDULED', assignedUserId: seed.ownerId, version: 1 });
    expect(meeting.startsAt.toISOString()).toBe('2030-01-15T13:00:00.000Z');
    const events = await db.select().from(s.crmMeetingEvents).where(eq(s.crmMeetingEvents.meetingId, meeting.id));
    expect(events.map((e) => [e.kind, e.actorType])).toEqual([['CREATED', 'USER']]);
    const activities = await db.select().from(s.crmActivities).where(and(eq(s.crmActivities.meetingId, meeting.id), eq(s.crmActivities.kind, 'MEETING_CREATED')));
    expect(activities).toHaveLength(1);
    expect(activities[0]).toMatchObject({ actorType: 'USER', actorUserId: seed.ownerId, causeReference: `meeting:${meeting.id}` });
    const rules = await db.select().from(s.crmMeetingReminders).where(eq(s.crmMeetingReminders.meetingId, meeting.id));
    expect(rules.map((r) => [r.minutesBefore, r.active])).toEqual([[30, true]]);
    const [card] = await db.select().from(s.crmOpportunities).where(eq(s.crmOpportunities.id, lead.opportunityId));
    expect(card.commercialStatus).toBe('QUALIFIED');
    const reminders = await occurrences(meeting.id);
    expect(reminders).toHaveLength(1);
    expect(reminders[0]).toMatchObject({ status: 'PENDING', scheduleRevision: 1 });
    expect(reminders[0].remindAt.toISOString()).toBe('2030-01-15T12:30:00.000Z');
  });

  it('mesma chave e mesmo corpo devolvem o mesmo resultado; outro corpo dá 409', async () => {
    const lead = await newLead();
    const key = randomUUID();
    const first = await meetings.create(ctx(), meetingInput(lead.leadId, lead.opportunityId), key);
    const again = await meetings.create(ctx(), meetingInput(lead.leadId, lead.opportunityId), key);
    expect(again).toEqual(first);
    const rows = await db.select().from(s.crmMeetings).where(eq(s.crmMeetings.companyId, seed.companyId));
    expect(rows).toHaveLength(1);
    const other = await failure(meetings.create(ctx(), meetingInput(lead.leadId, lead.opportunityId, '14:00', '15:00'), key));
    expect(other.status).toBe(409);
  });

  it('conflito com política WARN: sem allowConflict dá 409 MEETING_TIME_CONFLICT; com allowConflict devolve os conflitos', async () => {
    const lead = await newLead();
    const first = await meetings.create(ctx(), meetingInput(lead.leadId, null), randomUUID());
    const refused = await failure(meetings.create(ctx(), meetingInput(lead.leadId, null, '10:30', '11:30'), randomUUID()));
    expect(refused.status).toBe(409);
    expect(refused.body).toMatchObject({ code: 'MEETING_TIME_CONFLICT' });
    const accepted = await meetings.create(ctx(), meetingInput(lead.leadId, null, '10:30', '11:30', true), randomUUID());
    expect((accepted.conflicts as { id: string }[]).map((c) => c.id)).toEqual([first.meetingId]);
  });
});

describe('caracterização: reschedule e status', () => {
  it('reschedule muda horário, versão e revisão; versão velha dá 409', async () => {
    const lead = await newLead();
    const created = await meetings.create(ctx(), meetingInput(lead.leadId, null), randomUUID());
    const id = String(created.meetingId);
    const moved = await meetings.reschedule(ctx(), id, rescheduleMeetingSchema.parse({ expectedVersion: 1, startsAt: at('14:00'), endsAt: at('15:00') }));
    expect(moved).toMatchObject({ id, version: 2, scheduleRevision: 2 });
    expect(moved).not.toHaveProperty('idempotencyKey');
    expect(moved.startsAt.toISOString()).toBe('2030-01-15T17:00:00.000Z');
    expect(moved.endsAt.toISOString()).toBe('2030-01-15T18:00:00.000Z');
    const reminders = await occurrences(id);
    const pending = reminders.filter((r) => r.status === 'PENDING');
    expect(pending).toHaveLength(1);
    expect(pending[0].scheduleRevision).toBe(2);
    expect(pending[0].remindAt.toISOString()).toBe('2030-01-15T16:30:00.000Z');
    const events = await db.select().from(s.crmMeetingEvents).where(eq(s.crmMeetingEvents.meetingId, id)).orderBy(asc(s.crmMeetingEvents.occurredAt));
    expect(events.map((e) => e.kind)).toEqual(['CREATED', 'RESCHEDULED']);
    const stale = await failure(meetings.reschedule(ctx(), id, rescheduleMeetingSchema.parse({ expectedVersion: 1, startsAt: at('16:00'), endsAt: at('17:00') })));
    expect(stale.status).toBe(409);
  });

  it('reschedule que sobrepõe outra reunião do mesmo responsável dá 409 MEETING_TIME_CONFLICT sem allowConflict', async () => {
    const lead = await newLead();
    await meetings.create(ctx(), meetingInput(lead.leadId, null, '10:00', '11:00'), randomUUID());
    const second = String((await meetings.create(ctx(), meetingInput(lead.leadId, null, '14:00', '15:00'), randomUUID())).meetingId);
    const refused = await failure(meetings.reschedule(ctx(), second, rescheduleMeetingSchema.parse({ expectedVersion: 1, startsAt: at('10:30'), endsAt: at('11:30') })));
    expect(refused.status).toBe(409);
    expect(refused.body).toMatchObject({ code: 'MEETING_TIME_CONFLICT' });
    expect((await meetingRow(second)).version).toBe(1);
  });

  it('cancelar grava motivo e cancela lembretes; reagendar cancelada dá 400; voltar para SCHEDULED dá 400', async () => {
    const lead = await newLead();
    const created = await meetings.create(ctx(), meetingInput(lead.leadId, null), randomUUID());
    const id = String(created.meetingId);
    const canceled = await meetings.status(ctx(), id, meetingStatusSchema.parse({ expectedVersion: 1, status: 'CANCELED', cancellationReason: 'Cliente pediu' }));
    expect(canceled).toMatchObject({ status: 'CANCELED', cancellationReason: 'Cliente pediu', version: 2 });
    const pending = await db.select().from(s.crmMeetingReminderOccurrences)
      .where(and(eq(s.crmMeetingReminderOccurrences.meetingId, id), eq(s.crmMeetingReminderOccurrences.status, 'PENDING')));
    expect(pending).toHaveLength(0);
    const reminders = await occurrences(id);
    expect(reminders).toHaveLength(1);
    expect(reminders[0].status).toBe('CANCELED');
    const moved = await failure(meetings.reschedule(ctx(), id, rescheduleMeetingSchema.parse({ expectedVersion: 2, startsAt: at('14:00'), endsAt: at('15:00') })));
    expect(moved).toMatchObject({ status: 400, body: { message: 'Somente reuniões agendadas podem ser reagendadas' } });
    const back = await failure(meetings.status(ctx(), id, meetingStatusSchema.parse({ expectedVersion: 2, status: 'SCHEDULED' })));
    expect(back.status).toBe(400);
  });

  it('comportamento atual do site: reunião cancelada aceita status COMPLETED (a regra D13 do Nero fica na operação)', async () => {
    const lead = await newLead();
    const id = String((await meetings.create(ctx(), meetingInput(lead.leadId, null), randomUUID())).meetingId);
    await meetings.status(ctx(), id, meetingStatusSchema.parse({ expectedVersion: 1, status: 'CANCELED', cancellationReason: 'Cliente pediu' }));
    const done = await meetings.status(ctx(), id, meetingStatusSchema.parse({ expectedVersion: 2, status: 'COMPLETED', outcomeNotes: 'Aconteceu mesmo assim' }));
    expect(done).toMatchObject({ status: 'COMPLETED', outcomeNotes: 'Aconteceu mesmo assim', cancellationReason: null, canceledAt: null, version: 3 });
  });

  it('concluir grava notas e próximos passos; não compareceu sem notas', async () => {
    const lead = await newLead();
    const a = String((await meetings.create(ctx(), meetingInput(lead.leadId, null), randomUUID())).meetingId);
    const b = String((await meetings.create(ctx(), meetingInput(lead.leadId, null, '14:00', '15:00'), randomUUID())).meetingId);
    const done = await meetings.status(ctx(), a, meetingStatusSchema.parse({ expectedVersion: 1, status: 'COMPLETED', outcomeNotes: 'Fechou escopo', nextSteps: 'Enviar proposta' }));
    expect(done).toMatchObject({ status: 'COMPLETED', outcomeNotes: 'Fechou escopo', nextSteps: 'Enviar proposta' });
    expect(done.completedAt).not.toBeNull();
    const absent = await meetings.status(ctx(), b, meetingStatusSchema.parse({ expectedVersion: 1, status: 'NO_SHOW' }));
    expect(absent).toMatchObject({ status: 'NO_SHOW', outcomeNotes: null });
  });
});

class Rollback extends Error {}
/** Executa dentro de uma transação que é sempre desfeita, como o ensaio do Nero. */
async function rolledBack<T>(work: (tx: CrmTx) => Promise<T>): Promise<T> {
  let result: T | undefined;
  await expect(db.transaction(async (tx) => {
    result = await work(tx as unknown as CrmTx);
    throw new Rollback();
  })).rejects.toBeInstanceOf(Rollback);
  return result as T;
}
const byId = <R extends { id: unknown }>(rows: R[]) => [...rows].sort((a, b) => String(a.id).localeCompare(String(b.id)));
/** Tudo o que o CRM grava para a empresa (Spec INV-1). */
async function snapshot(companyId: string) {
  const tables = await Promise.all([
    db.select().from(s.crmContacts).where(eq(s.crmContacts.companyId, companyId)).then(byId),
    db.select().from(s.crmLeadEntries).where(eq(s.crmLeadEntries.companyId, companyId)).then(byId),
    db.select().from(s.crmOpportunities).where(eq(s.crmOpportunities.companyId, companyId)).then(byId),
    db.select().from(s.crmActivities).where(eq(s.crmActivities.companyId, companyId)).then(byId),
    db.select().from(s.crmMeetings).where(eq(s.crmMeetings.companyId, companyId)).then(byId),
    db.select().from(s.crmMeetingParticipants).where(eq(s.crmMeetingParticipants.companyId, companyId)).then(byId),
    db.select().from(s.crmMeetingEvents).where(eq(s.crmMeetingEvents.companyId, companyId)).then(byId),
    db.select().from(s.crmMeetingReminders).where(eq(s.crmMeetingReminders.companyId, companyId)).then(byId),
    db.select().from(s.crmMeetingReminderOccurrences).where(eq(s.crmMeetingReminderOccurrences.companyId, companyId)).then(byId),
  ]);
  return JSON.stringify(tables);
}

describe('INV-1: ensaio não grava', () => {
  it('createInTx em transação desfeita devolve o resultado e não deixa nada', async () => {
    const lead = await newLead();
    const before = await snapshot(seed.companyId);
    const result = await rolledBack((tx) => meetings.createInTx(tx, { ...ctx(), actorType: 'NERO', causeReference: 'nero:teste' }, meetingInput(lead.leadId, lead.opportunityId), randomUUID()));
    expect(result).toMatchObject({ conflicts: [], opportunityQualified: true });
    expect(await snapshot(seed.companyId)).toBe(before);
  });

  it('rescheduleInTx devolve reunião e conflitos e não deixa nada', async () => {
    const lead = await newLead();
    const blocking = await meetings.create(ctx(), meetingInput(lead.leadId, null, '14:00', '15:00'), randomUUID());
    const target = await meetings.create(ctx(), meetingInput(lead.leadId, null), randomUUID());
    const before = await snapshot(seed.companyId);
    const result = await rolledBack((tx) => meetings.rescheduleInTx(tx, ctx(), String(target.meetingId),
      rescheduleMeetingSchema.parse({ expectedVersion: 1, startsAt: at('14:30'), endsAt: at('15:30'), allowConflict: true })));
    expect(result.meeting).toMatchObject({ id: target.meetingId, version: 2 });
    expect(result.conflicts.map((c) => c.id)).toEqual([blocking.meetingId]);
    expect(await snapshot(seed.companyId)).toBe(before);
  });

  it('statusInTx (cancelar e concluir) não deixa nada', async () => {
    const lead = await newLead();
    const id = String((await meetings.create(ctx(), meetingInput(lead.leadId, null), randomUUID())).meetingId);
    const before = await snapshot(seed.companyId);
    const canceled = await rolledBack((tx) => meetings.statusInTx(tx, ctx(), id, meetingStatusSchema.parse({ expectedVersion: 1, status: 'CANCELED', cancellationReason: 'Teste' })));
    expect(canceled.status).toBe('CANCELED');
    const done = await rolledBack((tx) => meetings.statusInTx(tx, ctx(), id, meetingStatusSchema.parse({ expectedVersion: 1, status: 'COMPLETED' })));
    expect(done.status).toBe('COMPLETED');
    expect(await snapshot(seed.companyId)).toBe(before);
  });

  it('captureInTx não deixa nada', async () => {
    const before = await snapshot(seed.companyId);
    const result = await rolledBack((tx) => leads.captureInTx(ctx(), createLeadSchema.parse({ lead: { name: 'Ana Paula', phone: '11988880000' } }), randomUUID(), tx,
      undefined, { kind: 'NERO', namespace: 'nero:action', eventId: randomUUID() }));
    expect(result.leadId).toEqual(expect.any(String));
    expect(await snapshot(seed.companyId)).toBe(before);
  });
});

describe('captação com origem NERO (D14)', () => {
  it('grava entrada NERO e histórico com ator NERO, usuário e causa', async () => {
    const eventId = randomUUID();
    const result = await db.transaction((tx) => leads.captureInTx(ctx(), createLeadSchema.parse({ lead: { name: 'Ana Paula', phone: '11988880000' } }), eventId, tx as unknown as CrmTx,
      undefined, { kind: 'NERO', namespace: 'nero:action', eventId }));
    const [entry] = await db.select().from(s.crmLeadEntries).where(eq(s.crmLeadEntries.id, result.entryId));
    expect(entry).toMatchObject({ captureKind: 'NERO', sourceNamespace: 'nero:action', sourceEventId: eventId, actorUserId: seed.ownerId });
    const history = await db.select().from(s.crmActivities).where(eq(s.crmActivities.contactId, result.leadId));
    expect(history.length).toBeGreaterThanOrEqual(3);
    for (const row of history) expect(row).toMatchObject({ actorType: 'NERO', actorUserId: seed.ownerId, causeReference: `nero:${eventId}` });
  });

  it('sem origem continua com ator USER', async () => {
    const lead = await newLead('Bruno Dias');
    const history = await db.select().from(s.crmActivities).where(eq(s.crmActivities.contactId, lead.leadId));
    expect(history.map((row) => row.kind).sort()).toEqual(['CONTACT_CREATED', 'ENTRY_RECEIVED', 'OPPORTUNITY_CREATED']);
    for (const row of history) expect(row).toMatchObject({ actorType: 'USER', actorUserId: seed.ownerId, causeReference: null });
  });

  it('captação com origem FORM (pelo capture) continua com ator USER', async () => {
    const eventId = randomUUID();
    const result = await leads.capture(ctx(), createLeadSchema.parse({ lead: { name: 'Carla Mota' } }), randomUUID(), undefined, { kind: 'FORM', namespace: 'form:teste', eventId });
    const [entry] = await db.select().from(s.crmLeadEntries).where(eq(s.crmLeadEntries.id, result.entryId));
    expect(entry.captureKind).toBe('FORM');
    const history = await db.select().from(s.crmActivities).where(eq(s.crmActivities.contactId, result.leadId));
    expect(history).toHaveLength(3);
    for (const row of history) expect(row).toMatchObject({ actorType: 'USER', actorUserId: seed.ownerId, causeReference: null });
  });
});
