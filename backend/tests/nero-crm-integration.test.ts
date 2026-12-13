// backend/tests/nero-crm-integration.test.ts
// Nero CRM ponta a ponta no ActionService: INV-3, cancelamento, conflito novo, concorrência, duas empresas, auditoria e logs (Spec seções 7, 10, 13 e 14).
import { appDatabaseOf } from './helpers/crm-test-env.js';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Logger } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import { and, eq } from 'drizzle-orm';
import * as s from '@gestaonf/database/schema';
import { operationKey, type ProposeResult } from '../src/assistant/actions/action.service.js';
import type { ExecutionContext } from '../src/assistant/execution-context.js';
import { localParts } from '../src/assistant/tools/local-time.js';
import { ReportsReadService } from '../src/reports/reports-read.service.js';
import { reportFiltersSchema } from '../src/reports/reports.schemas.js';
import { resolveActor } from '../src/permissions/permission-resolver.js';
import { setupNeroCrm, type CrmFixture } from './nero-crm-fixture.js';
import { asCompany } from './rls/context-kit.js';

let f: CrmFixture;
let nero: ReturnType<CrmFixture['nero']>;
beforeAll(async () => {
  vi.stubEnv('JWT_SECRET', 'nero-crm-integration-isolated-secret-32c');
  f = await setupNeroCrm('nero_crm_integration');
  nero = f.nero();
}, 60_000);
afterAll(async () => { await f?.close(); vi.unstubAllEnvs(); });

function proposed(result: ProposeResult) {
  if (!result.ok) throw new Error(`${result.cause.kind}: ${result.cause.message} ${JSON.stringify(result.cause.fields)}`);
  return result;
}
function refused(result: ProposeResult) {
  if (result.ok) throw new Error(`A proposta deveria falhar, mas gerou: ${result.summary}`);
  return result.cause;
}
const one = (ctx: ExecutionContext, tool: string, args: Record<string, unknown>) => nero.propose(ctx, [{ tool, args }]);
const contactsNamed = (name: string) => f.db.select().from(s.crmContacts).where(eq(s.crmContacts.name, name));
const meetingsOf = (contactId: string) => f.db.select().from(s.crmMeetings).where(eq(s.crmMeetings.contactId, contactId));
const leadAndMeeting = (name: string, email: string, meeting: Record<string, unknown>) => [
  { tool: 'criar_lead', args: { nome: name, email } },
  { tool: 'criar_reuniao', args: { lead: { $ref: 0 }, ...meeting } },
];
const CHANGED = 'O resultado desta operação mudou desde o resumo. Peça uma nova proposta para conferir antes de confirmar.';

describe('INV-3 e cancelamento', () => {
  it('se a reunião falha na confirmação (início passou), o lead da mesma proposta também não é gravado', async () => {
    const ctx = await f.neroContext();
    const soon = localParts(new Date(Date.now() + 5 * 60_000), ctx.timezone);
    const result = proposed(await nero.propose(ctx, leadAndMeeting('Paulo Inv', 'paulo@example.test', { data: soon.date, inicio: soon.time, duracao_minutos: 30 })));
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(Date.now() + 6 * 60_000); // dentro da validade de 10 minutos da proposta
      expect(await nero.actions.confirm(result.actionId, ctx)).toMatchObject({ status: 'FAILED',
        cause: { kind: 'VALIDATION', operationIndex: 1, message: 'Esse horário já passou. Informe uma data e hora futuras.' } });
    } finally {
      vi.useRealTimers();
    }
    expect(await contactsNamed('Paulo Inv')).toHaveLength(0);
    expect(await f.db.select().from(s.crmLeadEntries).where(eq(s.crmLeadEntries.sourceEventId, operationKey(result.actionId, 0)))).toHaveLength(0);
  });

  it('proposta recusada pelo usuário não grava nada', async () => {
    const ctx = await f.neroContext();
    const result = proposed(await nero.propose(ctx, leadAndMeeting('Quim Recusa', 'quim@example.test', { data: '2041-03-04', inicio: '10:00', duracao_minutos: 30 })));
    await nero.actions.reject(result.actionId, ctx.conversationId, ctx.userId);
    expect(await nero.actions.confirm(result.actionId, ctx)).toMatchObject({ status: 'NOT_PENDING' });
    expect(await contactsNamed('Quim Recusa')).toHaveLength(0);
  });
});

describe('conflitos e concorrência (Spec seção 10)', () => {
  it('reunião sobreposta criada entre o resumo e a confirmação faz a confirmação falhar sem gravar', async () => {
    const rita = await f.lead('Rita Nova', { email: 'rita@example.test' });
    const ctx = await f.neroContext();
    const result = proposed(await one(ctx, 'criar_reuniao', { lead: rita.leadId, negociacao_id: null, data: '2041-03-05', inicio: '10:00', duracao_minutos: 60 }));
    expect(result.summary).not.toContain('⚠️');
    const site = await f.meeting(rita.leadId, '2041-03-05T10:30:00-03:00', '2041-03-05T11:30:00-03:00', { opportunityId: null });
    expect(await nero.actions.confirm(result.actionId, ctx)).toMatchObject({ status: 'FAILED', cause: { kind: 'CONFLICT', message: CHANGED } });
    expect((await meetingsOf(rita.leadId)).map((row) => row.id)).toEqual([site]);
  });
});

describe('duas empresas no mesmo número (INV-2, critério 14)', () => {
  it('leituras e gravações ficam na empresa da conversa', async () => {
    const other = await f.secondCompany('Filial');
    const here = await f.lead('Quitéria Alves', { email: 'quiteria@example.test' });
    const there = await f.lead('Quitéria Alves', { email: 'quiteria@filial.test', companyId: other });
    const mine = await f.meeting(here.leadId, '2041-03-07T10:00:00-03:00', '2041-03-07T11:00:00-03:00', { opportunityId: null });
    const theirs = await f.meeting(there.leadId, '2041-03-07T14:00:00-03:00', '2041-03-07T15:00:00-03:00', { opportunityId: null, companyId: other });
    const ctx = await f.neroContext();
    const found = await nero.read(ctx, 'buscar_leads')({ busca: 'Quitéria' });
    expect((found.output.leads as { id: string }[]).map((lead) => lead.id)).toEqual([here.leadId]);
    const agenda = await nero.read(ctx, 'consultar_agenda')({ periodo: 'DATA', data: '2041-03-07', escopo: 'TODAS', situacao: null });
    expect((agenda.output.reunioes as { id: string }[]).map((item) => item.id)).toEqual([mine]);
    expect(refused(await one(ctx, 'criar_reuniao', { lead: there.leadId, negociacao_id: null, data: '2041-03-08', inicio: '10:00', duracao_minutos: 30 })).message).toBe('Lead não encontrado');
    expect(refused(await one(ctx, 'desmarcar_reuniao', { reuniao_id: theirs })).message).toBe('Reunião não encontrada');
    expect(refused(await one(ctx, 'remarcar_reuniao', { reuniao_id: theirs, data: '2041-03-08', inicio: '10:00' })).message).toBe('Reunião não encontrada');
  });
});

describe('auditoria e logs (seção 13, critério 15)', () => {
  it('lead e reunião do Nero têm ator NERO, quem pediu e a referência da operação; logs só com ids', async () => {
    const spy = vi.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    try {
      const ctx = await f.neroContext();
      const result = proposed(await nero.propose(ctx, [
        { tool: 'criar_lead', args: { nome: 'Sara Lopes', telefone: '11944440000', email: 'sara@example.test' } },
        { tool: 'criar_reuniao', args: { lead: { $ref: 0 }, data: '2041-03-11', inicio: '09:00', duracao_minutos: 45 } },
      ]));
      expect(await nero.actions.confirm(result.actionId, ctx)).toMatchObject({ status: 'EXECUTED' });
      const leadKey = operationKey(result.actionId, 0), meetingKey = operationKey(result.actionId, 1);
      const [sara] = await contactsNamed('Sara Lopes');
      const [entry] = await f.db.select().from(s.crmLeadEntries).where(eq(s.crmLeadEntries.contactId, sara.id));
      expect(entry).toMatchObject({ captureKind: 'NERO', sourceNamespace: 'nero:action', sourceEventId: leadKey });
      const leadActivities = await f.db.select().from(s.crmActivities).where(and(eq(s.crmActivities.contactId, sara.id), eq(s.crmActivities.causeReference, `nero:${leadKey}`)));
      expect(leadActivities.length).toBeGreaterThan(0);
      for (const activity of leadActivities) expect(activity).toMatchObject({ actorType: 'NERO', actorUserId: f.seed.ownerId });
      const [meeting] = await meetingsOf(sara.id);
      const [created] = await f.db.select().from(s.crmActivities).where(and(eq(s.crmActivities.meetingId, meeting.id), eq(s.crmActivities.kind, 'MEETING_CREATED')));
      expect(created).toMatchObject({ actorType: 'NERO', actorUserId: f.seed.ownerId, causeReference: `nero:${meetingKey}` });
      const [event] = await f.db.select().from(s.crmMeetingEvents).where(and(eq(s.crmMeetingEvents.meetingId, meeting.id), eq(s.crmMeetingEvents.kind, 'CREATED')));
      expect(event).toMatchObject({ actorType: 'NERO', actorUserId: f.seed.ownerId });

      const events = spy.mock.calls.map(([payload]) => payload)
        .filter((payload): payload is Record<string, unknown> => typeof payload === 'object' && payload !== null && String((payload as { event?: unknown }).event).startsWith('nero_crm_'));
      expect(events.map((payload) => payload.event)).toEqual(['nero_crm_lead_created', 'nero_crm_meeting_created']);
      expect(events[0]).toMatchObject({ companyId: f.seed.companyId, userId: f.seed.ownerId, leadId: sara.id, actionId: result.actionId });
      expect(events[1]).toMatchObject({ companyId: f.seed.companyId, userId: f.seed.ownerId, meetingId: meeting.id });
      const logged = JSON.stringify(events);
      for (const personal of ['Sara Lopes', 'sara@example.test', '11944440000']) expect(logged).not.toContain(personal);
    } finally {
      spy.mockRestore();
    }
  });

  it('o lead do Nero entra no relatório "Entradas de leads" filtrado por NERO (critério 3)', async () => {
    const ctx = await f.neroContext();
    const result = proposed(await one(ctx, 'criar_lead', { nome: 'Tais Relatorio', email: 'tais@example.test' }));
    expect(await nero.actions.confirm(result.actionId, ctx)).toMatchObject({ status: 'EXECUTED' });
    const reports = f.app.get(ReportsReadService);
    const day = (offset: number) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
    const period = { from: day(-1), to: day(1) };
    const actor = await resolveActor(appDatabaseOf(f.db).db, f.seed.ownerId, f.seed.companyId);
    if (!actor) throw new Error('Titular sem acesso à empresa de teste');
    const byNero = await asCompany(f.seed.companyId, f.seed.ownerId, () => reports.read(actor, 'lead-entries', reportFiltersSchema.parse({ captureKind: 'NERO', ...period }), 'test:report'));
    const manual = await asCompany(f.seed.companyId, f.seed.ownerId, () => reports.read(actor, 'lead-entries', reportFiltersSchema.parse({ captureKind: 'MANUAL', ...period }), 'test:report'));
    expect(JSON.stringify(byNero)).toContain('Tais Relatorio');
    expect(JSON.stringify(manual)).not.toContain('Tais Relatorio');
  });
});

describe('duas empresas: responsáveis e leitura de agenda sem vazamento', () => {
  it('listar_responsaveis e consultar_agenda mostram só a empresa da conversa, mesmo com o titular nas duas', async () => {
    const other = await f.secondCompany('Filial Dois');
    const [stranger] = await f.db.insert(s.users).values({ name: 'Só da Filial', email: `${Math.random()}@example.test`, emailVerifiedAt: new Date() }).returning();
    await f.db.insert(s.companyUsers).values({ companyId: other, userId: stranger.id, role: 'COLLABORATOR' });
    const there = await f.lead('Ubirajara Filial', { email: 'ubi@filial.test', companyId: other });
    const theirs = await f.meeting(there.leadId, '2041-03-12T10:00:00-03:00', '2041-03-12T11:00:00-03:00', { opportunityId: null, companyId: other });
    const here = await nero.read(await f.neroContext(), 'listar_responsaveis')({});
    expect((here.output.usuarios as { id: string }[]).map((user) => user.id)).not.toContain(stranger.id);
    const there2 = await nero.read(await f.neroContext({ companyId: other }), 'listar_responsaveis')({});
    expect((there2.output.usuarios as { id: string }[]).map((user) => user.id)).toContain(stranger.id);
    const agendaHere = await nero.read(await f.neroContext({ today: '2041-03-12' }), 'consultar_agenda')({ periodo: 'DATA', data: '2041-03-12', escopo: 'TODAS', situacao: null });
    expect((agendaHere.output.reunioes as { id: string }[]).map((item) => item.id)).not.toContain(theirs);
    const agendaThere = await nero.read(await f.neroContext({ today: '2041-03-12', companyId: other }), 'consultar_agenda')({ periodo: 'DATA', data: '2041-03-12', escopo: 'TODAS', situacao: null });
    expect((agendaThere.output.reunioes as { id: string }[]).map((item) => item.id)).toEqual([theirs]);
  });
});

describe('erro de SQL dentro do lote desfaz tudo (INV-3)', () => {
  it('falha ao gravar a reunião (erro do banco) não deixa o lead da mesma proposta', async () => {
    const ctx = await f.neroContext();
    const result = proposed(await nero.propose(ctx, leadAndMeeting('Valdo Rollback', 'valdo@example.test', { data: '2041-03-13', inicio: '10:00', duracao_minutos: 30 })));
    await f.db.execute(sql`CREATE FUNCTION nero_test_boom() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'falha de teste'; END $$`);
    await f.db.execute(sql`CREATE TRIGGER nero_test_boom BEFORE INSERT ON crm_meetings FOR EACH ROW EXECUTE FUNCTION nero_test_boom()`);
    try {
      const outcome = await nero.actions.confirm(result.actionId, ctx);
      expect(outcome).toMatchObject({ status: 'RETRYABLE', cause: { kind: 'UNEXPECTED' } });
    } finally {
      await f.db.execute(sql`DROP TRIGGER nero_test_boom ON crm_meetings`);
      await f.db.execute(sql`DROP FUNCTION nero_test_boom()`);
    }
    expect(await contactsNamed('Valdo Rollback')).toHaveLength(0);
    expect(await f.db.select().from(s.crmLeadEntries).where(eq(s.crmLeadEntries.sourceEventId, operationKey(result.actionId, 0)))).toHaveLength(0);
  });
});
