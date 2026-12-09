import 'reflect-metadata';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Global, Module, type INestApplicationContext } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { config } from 'dotenv';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import postgres from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';
import { readMigrationFiles } from 'drizzle-orm/migrator';
import { and, asc, eq } from 'drizzle-orm';
import * as s from '@gestaonf/database/schema';
import { DatabaseService } from '../src/database/database.module.js';
import { CrmModule } from '../src/crm/crm.module.js';
import { LeadCaptureService } from '../src/crm/lead-capture.service.js';
import { OpportunitiesService } from '../src/crm/opportunities.service.js';
import { MeetingsService } from '../src/crm/meetings.service.js';
import { ProposalsService } from '../src/crm/proposals.service.js';
import { SalesService } from '../src/sales/sales.service.js';
import { resolveActor } from '../src/permissions/permission-resolver.js';
import type { Actor } from '../src/permissions/actor.js';
import { createEntrySchema, createLeadSchema, statusSchema } from '../src/crm/crm.schemas.js';
import { createMeetingSchema, meetingStatusSchema, rescheduleMeetingSchema, updateMeetingSchema } from '../src/crm/meeting.schemas.js';
import { createProposalSchema } from '../src/crm/proposal.schemas.js';

// Escopo: automações de status do CRM e o entorno (Spec "Status automáticos do CRM", seção 13).
config({ path: fileURLToPath(new URL('../../.env', import.meta.url)), quiet: true });
const databaseName = `gestaonf_crm_status_test_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
let admin: ReturnType<typeof postgres>, client: ReturnType<typeof postgres>, db: ReturnType<typeof drizzle<typeof s>>;
let app: INestApplicationContext;
let leads: LeadCaptureService, cards: OpportunitiesService, meetings: MeetingsService, proposals: ProposalsService, sales: SalesService;
let owner: string, company: string, service: string, actor: Actor;

const STATUSES = ['NEW', 'CONTACTING', 'QUALIFIED', 'DISQUALIFIED', 'LOST', 'WON'] as const;
type Status = typeof STATUSES[number];
const REQUALIFIED: readonly Status[] = ['NEW', 'CONTACTING', 'LOST', 'DISQUALIFIED'];
const ctx = () => ({ userId: owner, companyId: company });

@Global()
@Module({ providers: [{ provide: DatabaseService, useFactory: () => ({ db }) }], exports: [DatabaseService] })
class TestDatabaseModule {}
@Module({ imports: [TestDatabaseModule, CrmModule] })
class TestAppModule {}

async function newLead() {
  return leads.create(ctx(), createLeadSchema.parse({ lead: { name: 'Maria' }, interest: { primaryServiceId: service } }), randomUUID());
}
async function opportunity(id: string) {
  const [row] = await db.select().from(s.crmOpportunities).where(eq(s.crmOpportunities.id, id));
  return row;
}
async function setStatus(id: string, status: Status) {
  const current = await opportunity(id);
  if (current.commercialStatus === status) return;
  const withReason = status === 'LOST' || status === 'DISQUALIFIED';
  await cards.status(ctx(), id, statusSchema.parse({
    expectedVersion: current.version, status, ...(withReason ? { reasonCode: 'PRICE', reasonText: 'Sem orçamento' } : {}),
  }));
}
async function setCrmAutomation(value: boolean) {
  await db.insert(s.companySettings).values({ companyId: company, crmStatusAutomation: value })
    .onConflictDoUpdate({ target: s.companySettings.companyId, set: { crmStatusAutomation: value } });
}
async function statusChanges(opportunityId: string) {
  return db.select().from(s.crmActivities)
    .where(and(eq(s.crmActivities.opportunityId, opportunityId), eq(s.crmActivities.kind, 'STATUS_CHANGED')))
    .orderBy(asc(s.crmActivities.occurredAt), asc(s.crmActivities.recordedAt), asc(s.crmActivities.id));
}
async function lastStatusChange(opportunityId: string) {
  const list = await statusChanges(opportunityId);
  return list[list.length - 1];
}
function meetingInput(contactId: string, opportunityId: string | null) {
  return createMeetingSchema.parse({
    contactId, opportunityId, startsAt: '2030-01-15T14:00:00-03:00', endsAt: '2030-01-15T15:00:00-03:00',
    reminderMinutes: [], allowConflict: true,
  });
}
function schedule(contactId: string, opportunityId: string | null) {
  return meetings.create(ctx(), meetingInput(contactId, opportunityId), randomUUID());
}
const proposalItem = () => ({ serviceId: service, quantity: '1.0000', unitPrice: '1000.00' });
async function acceptedProposal(opportunityId: string) {
  const created = await proposals.create(ctx(), createProposalSchema.parse({ opportunityId, newCustomer: {}, items: [proposalItem()] }), randomUUID());
  const id = String(created.proposalId);
  // A criação já emite a proposta (SENT); falta só o aceite.
  const [issued] = await db.select({ version: s.crmProposals.version }).from(s.crmProposals).where(eq(s.crmProposals.id, id));
  await proposals.transition(ctx(), id, 'accept', { expectedVersion: issued.version }, randomUUID());
  return id;
}
async function convertProposal(proposalId: string) {
  const [p] = await db.select().from(s.crmProposals).where(eq(s.crmProposals.id, proposalId));
  const converted = await proposals.convert(ctx(), proposalId, { expectedVersion: p.version }, randomUUID(), actor);
  return String(converted.saleId);
}
/** Completa o rascunho com data da venda e uma forma de pagamento que soma o total. */
async function readyDraft(saleId: string) {
  const [sale] = await db.update(s.sales).set({ soldOn: '2030-01-10' }).where(eq(s.sales.id, saleId)).returning();
  await db.insert(s.saleInstallments).values({ companyId: company, saleId, number: 1, paymentMethod: 'PIX', amount: sale.totalAmount, dueOn: '2030-02-10' });
}
async function saleVersion(saleId: string) {
  const [sale] = await db.select({ version: s.sales.version }).from(s.sales).where(eq(s.sales.id, saleId));
  return sale.version;
}
async function confirm(saleId: string) {
  return sales.confirm(actor, saleId, { expectedVersion: await saleVersion(saleId), initialReceipts: [] }, 'test:confirm');
}
async function cancel(saleId: string) {
  return sales.cancel(company, saleId, owner, await saleVersion(saleId), 'Cliente desistiu');
}
async function confirmedSale(proposalId: string) {
  const saleId = await convertProposal(proposalId);
  await readyDraft(saleId);
  await confirm(saleId);
  return saleId;
}

beforeAll(async () => {
  const databaseUrl = process.env.CRM_TEST_DATABASE_URL ?? process.env.DATABASE_URL;
  if (!databaseUrl) throw new Error('Defina DATABASE_URL para o teste isolado');
  admin = postgres(databaseUrl, { max: 1, onnotice: () => {} });
  await admin.unsafe(`CREATE DATABASE "${databaseName}"`);
  const url = new URL(databaseUrl); url.pathname = `/${databaseName}`;
  client = postgres(url.toString(), { max: 10, onnotice: () => {} });
  const migrationsFolder = fileURLToPath(new URL('../database/drizzle', import.meta.url));
  for (const migration of readMigrationFiles({ migrationsFolder })) for (const statement of migration.sql) await client.unsafe(statement);
  db = drizzle(client, { schema: s });
  vi.stubEnv('JWT_SECRET', 'crm-status-isolated-test-secret-with-32-characters');
  app = await NestFactory.createApplicationContext(TestAppModule, { logger: false });
  leads = app.get(LeadCaptureService); cards = app.get(OpportunitiesService); meetings = app.get(MeetingsService);
  proposals = app.get(ProposalsService); sales = app.get(SalesService);
}, 60_000);

afterAll(async () => {
  if (app) await app.close();
  if (client) await client.end();
  if (admin) {
    if (!/^gestaonf_crm_status_test_[a-f0-9]{12}$/.test(databaseName)) throw new Error('Banco isolado inválido');
    await admin.unsafe(`DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`);
    await admin.end();
  }
  vi.unstubAllEnvs();
});

beforeEach(async () => {
  // Cada teste usa empresa nova: configurações do CRM e contadores começam do padrão.
  const [user] = await db.insert(s.users).values({ name: 'Gestora', email: `${randomUUID()}@example.test`, emailVerifiedAt: new Date() }).returning();
  owner = user.id;
  const [account] = await db.insert(s.accounts).values({ ownerUserId: owner, name: 'Conta de teste', status: 'ACTIVE', requestKey: randomUUID(), requestHash: '0'.repeat(64) }).returning();
  await db.insert(s.accountSubscriptions).values({ accountId: account.id, status: 'ACTIVE', source: 'LEGACY_DEV' });
  const [created] = await db.insert(s.companies).values({ accountId: account.id, tradeName: 'Empresa de teste' }).returning();
  company = created.id;
  await db.insert(s.companyUsers).values({ companyId: company, userId: owner, role: 'OWNER' });
  const resolved = await resolveActor(db, owner, company);
  if (!resolved) throw new Error('Titular sem acesso à empresa de teste');
  actor = resolved;
  const [registered] = await db.insert(s.services).values({ companyId: company, name: 'Implantação', suggestedUnitPrice: '1000.00' }).returning();
  service = registered.id;
});

describe('lead novo entra como NEW (RN-1)', () => {
  it('captação de lead, nova entrada e proposta para cliente sem lead criam negociação NEW', async () => {
    const lead = await newLead();
    const entry = await leads.addEntry(ctx(), lead.leadId, createEntrySchema.parse({}), randomUUID());
    const [customer] = await db.insert(s.customers).values({ companyId: company, name: 'Cliente direto' }).returning();
    const created = await proposals.create(ctx(), createProposalSchema.parse({ customerId: customer.id, createOpportunity: true, items: [proposalItem()] }), randomUUID());
    const [proposal] = await db.select().from(s.crmProposals).where(eq(s.crmProposals.id, String(created.proposalId)));
    for (const id of [lead.opportunityId, entry.opportunityId, proposal.opportunityId]) {
      expect((await opportunity(id)).commercialStatus).toBe('NEW');
    }
  });
});

describe('reunião: casos sem mudança de regra', () => {
  it.each(STATUSES)('status inicial %s com a automação desligada não muda', async (initial) => {
    await setCrmAutomation(false);
    const lead = await newLead();
    await setStatus(lead.opportunityId, initial);
    const result = await schedule(lead.leadId, lead.opportunityId);
    expect(result.opportunityQualified).toBe(false);
    expect((await opportunity(lead.opportunityId)).commercialStatus).toBe(initial);
    expect((await statusChanges(lead.opportunityId)).filter(a => a.causeReference?.startsWith('meeting:'))).toHaveLength(0);
  });

  it('repetir a criação com a mesma chave não qualifica de novo (RN-7)', async () => {
    const lead = await newLead();
    const key = randomUUID(), input = meetingInput(lead.leadId, lead.opportunityId);
    const first = await meetings.create(ctx(), input, key);
    expect(first.opportunityQualified).toBe(true);
    await setStatus(lead.opportunityId, 'CONTACTING');
    const replay = await meetings.create(ctx(), input, key);
    expect(replay).toEqual(first);
    expect((await opportunity(lead.opportunityId)).commercialStatus).toBe('CONTACTING');
    expect((await statusChanges(lead.opportunityId)).filter(a => a.causeReference?.startsWith('meeting:'))).toHaveLength(1);
  });

  it('reunião sem negociação vinculada não muda nenhuma situação (RN-6)', async () => {
    const lead = await newLead();
    await setStatus(lead.opportunityId, 'LOST');
    const result = await schedule(lead.leadId, null);
    expect(result.opportunityQualified).toBe(false);
    expect((await opportunity(lead.opportunityId)).commercialStatus).toBe('LOST');
  });

  it('cancelar, reabrir, editar, reagendar e concluir a reunião não mudam a negociação (RN-6)', async () => {
    const lead = await newLead();
    const id = String((await schedule(lead.leadId, lead.opportunityId)).meetingId);
    const version = async () => (await db.select({ version: s.crmMeetings.version }).from(s.crmMeetings).where(eq(s.crmMeetings.id, id)))[0].version;
    await meetings.status(ctx(), id, meetingStatusSchema.parse({ expectedVersion: await version(), status: 'CANCELED' }));
    expect((await opportunity(lead.opportunityId)).commercialStatus).toBe('QUALIFIED');
    await setStatus(lead.opportunityId, 'LOST');
    await meetings.reopen(ctx(), id, { expectedVersion: await version(), allowConflict: true });
    expect((await opportunity(lead.opportunityId)).commercialStatus).toBe('LOST');
    await meetings.update(ctx(), id, updateMeetingSchema.parse({ expectedVersion: await version(), meetingUrl: 'https://example.test/sala', allowConflict: true }));
    await meetings.reschedule(ctx(), id, rescheduleMeetingSchema.parse({ expectedVersion: await version(), startsAt: '2030-01-16T14:00:00-03:00', endsAt: '2030-01-16T15:00:00-03:00', allowConflict: true }));
    await meetings.status(ctx(), id, meetingStatusSchema.parse({ expectedVersion: await version(), status: 'COMPLETED' }));
    expect((await opportunity(lead.opportunityId)).commercialStatus).toBe('LOST');
    expect((await statusChanges(lead.opportunityId)).filter(a => a.causeReference?.startsWith('meeting:'))).toHaveLength(1);
  });

  it('marcar não comparecimento não muda a negociação (RN-6)', async () => {
    const lead = await newLead();
    await setStatus(lead.opportunityId, 'QUALIFIED');
    const id = String((await schedule(lead.leadId, lead.opportunityId)).meetingId);
    await setStatus(lead.opportunityId, 'LOST');
    const before = (await statusChanges(lead.opportunityId)).filter(a => a.causeReference?.startsWith('meeting:')).length;
    const [meeting] = await db.select({ version: s.crmMeetings.version }).from(s.crmMeetings).where(eq(s.crmMeetings.id, id));
    await meetings.status(ctx(), id, meetingStatusSchema.parse({ expectedVersion: meeting.version, status: 'NO_SHOW' }));
    expect((await opportunity(lead.opportunityId)).commercialStatus).toBe('LOST');
    expect((await statusChanges(lead.opportunityId)).filter(a => a.causeReference?.startsWith('meeting:'))).toHaveLength(before);
  });
});

describe('ganho pela confirmação do pedido de proposta', () => {
  it('converter não muda a situação; confirmar marca WON com a causa do pedido (RN-8, RN-9)', async () => {
    const lead = await newLead();
    await setStatus(lead.opportunityId, 'CONTACTING');
    const saleId = await convertProposal(await acceptedProposal(lead.opportunityId));
    expect((await opportunity(lead.opportunityId)).commercialStatus).toBe('CONTACTING');
    await readyDraft(saleId);
    await confirm(saleId);
    const won = await opportunity(lead.opportunityId);
    expect(won.commercialStatus).toBe('WON');
    expect(won.closedAt).not.toBeNull();
    expect(await lastStatusChange(lead.opportunityId)).toMatchObject({ causeReference: `sale:${saleId}`, changes: { before: 'CONTACTING', after: 'WON' } });
  });

  it('WON manual não é desfeito pelo cancelamento do pedido de proposta (RN-14, RN-15)', async () => {
    const lead = await newLead();
    const proposalId = await acceptedProposal(lead.opportunityId);
    await setStatus(lead.opportunityId, 'WON');
    const saleId = await confirmedSale(proposalId);
    expect((await statusChanges(lead.opportunityId)).some(a => a.causeReference === `sale:${saleId}`)).toBe(false);
    await cancel(saleId);
    expect((await opportunity(lead.opportunityId)).commercialStatus).toBe('WON');
  });

  it('WON automático seguido de LOST e WON manuais não é desfeito pelo cancelamento (RN-12)', async () => {
    const lead = await newLead();
    const saleId = await confirmedSale(await acceptedProposal(lead.opportunityId));
    await setStatus(lead.opportunityId, 'LOST');
    await setStatus(lead.opportunityId, 'WON');
    await cancel(saleId);
    expect((await opportunity(lead.opportunityId)).commercialStatus).toBe('WON');
  });
});

describe('reunião qualifica a negociação vinculada (RN-3 a RN-5)', () => {
  it.each(STATUSES)('status inicial %s com a automação ligada', async (initial) => {
    const lead = await newLead();
    await setStatus(lead.opportunityId, initial);
    const before = await opportunity(lead.opportunityId);
    const result = await schedule(lead.leadId, lead.opportunityId);
    const after = await opportunity(lead.opportunityId);
    const fromMeeting = (await statusChanges(lead.opportunityId)).filter(a => a.causeReference === `meeting:${result.meetingId}`);
    if (REQUALIFIED.includes(initial)) {
      expect(result.opportunityQualified).toBe(true);
      expect(after).toMatchObject({ commercialStatus: 'QUALIFIED', closedAt: null, reasonCode: null, reasonText: null });
      expect(fromMeeting).toHaveLength(1);
      expect(fromMeeting[0].actorType).toBe('SYSTEM');
      expect(fromMeeting[0].changes).toMatchObject({ commercialStatus: { before: initial, after: 'QUALIFIED' } });
      if (initial === 'LOST' || initial === 'DISQUALIFIED') {
        expect(fromMeeting[0].changes).toMatchObject({
          closedAt: { before: before.closedAt!.toISOString(), after: null },
          reasonCode: { before: 'PRICE', after: null },
          reasonText: { before: 'Sem orçamento', after: null },
        });
      } else {
        expect(fromMeeting[0].changes).toEqual({ commercialStatus: { before: initial, after: 'QUALIFIED' } });
      }
    } else {
      expect(result.opportunityQualified).toBe(false);
      expect(after.commercialStatus).toBe(initial);
      expect(after.closedAt?.toISOString() ?? null).toBe(before.closedAt?.toISOString() ?? null);
      expect(fromMeeting).toHaveLength(0);
    }
  });
});

describe('concorrência: confirmar o pedido × agendar a reunião', () => {
  it('sobre negociação LOST, as duas operações concluem e a negociação termina WON', async () => {
    const lead = await newLead();
    const saleId = await convertProposal(await acceptedProposal(lead.opportunityId));
    await readyDraft(saleId);
    await setStatus(lead.opportunityId, 'LOST');
    const version = await saleVersion(saleId);
    const results = await Promise.allSettled([
      sales.confirm(actor, saleId, { expectedVersion: version, initialReceipts: [] }, 'test:confirm'),
      schedule(lead.leadId, lead.opportunityId),
    ]);
    expect(results.map(r => r.status)).toEqual(['fulfilled', 'fulfilled']);
    expect((await opportunity(lead.opportunityId)).commercialStatus).toBe('WON');
  });
});

describe('cancelamento do pedido de proposta (RN-11 a RN-14)', () => {
  it('cancelar o pedido que marcou WON volta a negociação para QUALIFIED e reabre a proposta', async () => {
    const lead = await newLead();
    await setStatus(lead.opportunityId, 'CONTACTING');
    const proposalId = await acceptedProposal(lead.opportunityId);
    const saleId = await confirmedSale(proposalId);
    await cancel(saleId);
    expect(await opportunity(lead.opportunityId)).toMatchObject({ commercialStatus: 'QUALIFIED', closedAt: null, reasonCode: null, reasonText: null });
    expect(await lastStatusChange(lead.opportunityId)).toMatchObject({ causeReference: `sale-cancel:${saleId}`, changes: { before: 'WON', after: 'QUALIFIED' } });
    const [proposal] = await db.select().from(s.crmProposals).where(eq(s.crmProposals.id, proposalId));
    expect(proposal.status).toBe('ACCEPTED');
  });

  it('com dois pedidos confirmados, cancelar um mantém WON e cancelar o último volta para QUALIFIED', async () => {
    const lead = await newLead();
    const first = await acceptedProposal(lead.opportunityId);
    const second = await acceptedProposal(lead.opportunityId);
    const saleA = await confirmedSale(first);
    const saleB = await confirmedSale(second);
    expect((await statusChanges(lead.opportunityId)).filter(a => a.causeReference?.startsWith('sale:'))).toHaveLength(1);
    await cancel(saleA);
    expect((await opportunity(lead.opportunityId)).commercialStatus).toBe('WON');
    await cancel(saleB);
    expect(await opportunity(lead.opportunityId)).toMatchObject({ commercialStatus: 'QUALIFIED', closedAt: null });
    expect(await lastStatusChange(lead.opportunityId)).toMatchObject({ causeReference: `sale-cancel:${saleB}` });
  });
});

describe('concorrência: dois cancelamentos simultâneos', () => {
  it('cancelar os dois pedidos ao mesmo tempo termina em QUALIFIED com uma única reversão', async () => {
    const lead = await newLead();
    const saleA = await confirmedSale(await acceptedProposal(lead.opportunityId));
    const saleB = await confirmedSale(await acceptedProposal(lead.opportunityId));
    const [versionA, versionB] = await Promise.all([saleVersion(saleA), saleVersion(saleB)]);
    const results = await Promise.allSettled([
      sales.cancel(company, saleA, owner, versionA, 'Cliente desistiu'),
      sales.cancel(company, saleB, owner, versionB, 'Cliente desistiu'),
    ]);
    expect(results.map(r => r.status)).toEqual(['fulfilled', 'fulfilled']);
    expect((await opportunity(lead.opportunityId)).commercialStatus).toBe('QUALIFIED');
    expect((await statusChanges(lead.opportunityId)).filter(a => a.causeReference?.startsWith('sale-cancel:'))).toHaveLength(1);
  });
});

describe('cancelamento: histórico e configuração', () => {
  it('ganho por A, cancelar A, novo ganho por B e cancelar B terminam em QUALIFIED com duas reversões', async () => {
    const lead = await newLead();
    const saleA = await confirmedSale(await acceptedProposal(lead.opportunityId));
    await cancel(saleA);
    expect((await opportunity(lead.opportunityId)).commercialStatus).toBe('QUALIFIED');
    const saleB = await confirmedSale(await acceptedProposal(lead.opportunityId));
    expect((await opportunity(lead.opportunityId)).commercialStatus).toBe('WON');
    await cancel(saleB);
    expect(await opportunity(lead.opportunityId)).toMatchObject({ commercialStatus: 'QUALIFIED', closedAt: null });
    expect((await statusChanges(lead.opportunityId)).filter(a => a.causeReference?.startsWith('sale-cancel:'))).toHaveLength(2);
  });

  it('com a automação desligada depois do ganho automático, o cancelamento não reverte a negociação (Spec Configurações D5)', async () => {
    const lead = await newLead();
    const proposalId = await acceptedProposal(lead.opportunityId);
    const saleId = await confirmedSale(proposalId);
    expect((await opportunity(lead.opportunityId)).commercialStatus).toBe('WON');
    await setCrmAutomation(false);
    await cancel(saleId);
    expect((await opportunity(lead.opportunityId)).commercialStatus).toBe('WON');
    const [proposal] = await db.select().from(s.crmProposals).where(eq(s.crmProposals.id, proposalId));
    expect(proposal.status).toBe('ACCEPTED');
  });
});

describe('chave única desligada (Spec Configurações T6)', () => {
  it('reunião não qualifica', async () => {
    await setCrmAutomation(false);
    const lead = await newLead();
    const result = await schedule(lead.leadId, lead.opportunityId);
    expect(result.opportunityQualified).toBe(false);
    expect((await opportunity(lead.opportunityId)).commercialStatus).toBe('NEW');
  });
  it('confirmação não leva para Ganho e a proposta vira CONVERTED', async () => {
    await setCrmAutomation(false);
    const lead = await newLead();
    const proposalId = await acceptedProposal(lead.opportunityId);
    await confirmedSale(proposalId);
    expect((await opportunity(lead.opportunityId)).commercialStatus).not.toBe('WON');
    const [proposal] = await db.select().from(s.crmProposals).where(eq(s.crmProposals.id, proposalId));
    expect(proposal.status).toBe('CONVERTED');
  });
});

describe('concorrência: confirmar B × cancelar A', () => {
  it('com o toggle ligado, as duas operações concluem e a negociação termina WON', async () => {
    const lead = await newLead();
    const saleA = await confirmedSale(await acceptedProposal(lead.opportunityId));
    const saleB = await convertProposal(await acceptedProposal(lead.opportunityId));
    await readyDraft(saleB);
    const [versionA, versionB] = await Promise.all([saleVersion(saleA), saleVersion(saleB)]);
    const results = await Promise.allSettled([
      sales.cancel(company, saleA, owner, versionA, 'Cliente desistiu'),
      sales.confirm(actor, saleB, { expectedVersion: versionB, initialReceipts: [] }, 'test:confirm'),
    ]);
    expect(results.map(r => r.status)).toEqual(['fulfilled', 'fulfilled']);
    expect((await opportunity(lead.opportunityId)).commercialStatus).toBe('WON');
  });
});
