// backend/tests/crm-proposals-intx.test.ts
// Caracterização do ProposalsService, INV-1 (ensaio não grava), autoria NERO e rascunho com opções (Spec Nero propostas, seção 7).
import 'reflect-metadata';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { HttpException, type INestApplicationContext } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { and, asc, eq, isNull } from 'drizzle-orm';
import * as s from '@gestaonf/database/schema';
import type { PermissionKey } from '@gestaonf/permissions';
import { appDatabaseOf, createContext, createTestDatabase, seedCompany, seedMember, type TestDb } from './helpers/crm-test-env.js';
import { companyContext, withCallerContext, withContext, type InContext } from './rls/context-kit.js';
import { CrmModule } from '../src/crm/crm.module.js';
import { LeadCaptureService } from '../src/crm/lead-capture.service.js';
import { ProposalsService } from '../src/crm/proposals.service.js';
import { SalesService, type SalesTx } from '../src/sales/sales.service.js';
import type { ProposalSnapshot } from '../src/crm/proposal.types.js';
import { commandHash, type CrmTx } from '../src/crm/crm-normalization.js';
import { createLeadSchema } from '../src/crm/crm.schemas.js';
import { createProposalSchema } from '../src/crm/proposal.schemas.js';
import { resolveActor } from '../src/permissions/permission-resolver.js';
import { isPermissionDenial, PermissionDeniedException } from '../src/permissions/actor.js';

let database: Awaited<ReturnType<typeof createTestDatabase>>;
let db: TestDb;
let app: INestApplicationContext;
let proposals: InContext<ProposalsService>;
let capture: InContext<LeadCaptureService>;
let seed: Awaited<ReturnType<typeof seedCompany>>;
let service: typeof s.services.$inferSelect;
const ctx = () => ({ userId: seed.ownerId, companyId: seed.companyId });

beforeAll(async () => {
  vi.stubEnv('JWT_SECRET', 'crm-proposals-intx-isolated-secret-with-32c');
  database = await createTestDatabase('crm_proposals');
  db = database.db;
  await database.migrate();
  app = await createContext(db, CrmModule);
  // Domínio como gestaonf_app na empresa do beforeEach (Spec RLS 00, R23).
  const scope = () => companyContext(seed.companyId, seed.ownerId);
  proposals = withCallerContext(app.get(ProposalsService));
  capture = withContext(app.get(LeadCaptureService), scope);
}, 60_000);

afterAll(async () => {
  await app?.close();
  await database?.drop();
  vi.unstubAllEnvs();
});

beforeEach(async () => {
  seed = await seedCompany(db);
  [service] = await db.insert(s.services).values({ companyId: seed.companyId, name: 'Consultoria', suggestedUnitPrice: '1000.00' }).returning();
});

const item = (over: Record<string, unknown> = {}) => ({ serviceId: service.id, quantity: '1.0000', unitPrice: '1000.00', ...over });
async function newLead(name = 'Diego Ramos') {
  return capture.create(ctx(), createLeadSchema.parse({ lead: { name, email: `${randomUUID()}@example.test` }, interest: { primaryServiceId: service.id } }), randomUUID());
}
async function proposalRow(id: string) {
  const [row] = await db.select().from(s.crmProposals).where(eq(s.crmProposals.id, id));
  return row;
}
async function actor(userId = seed.ownerId) {
  const resolved = await resolveActor(appDatabaseOf(db).db, userId, seed.companyId);
  if (!resolved) throw new Error('Usuário sem acesso à empresa de teste');
  return resolved;
}
const member = (permissions: PermissionKey[]) => seedMember(db, seed, 'COLLABORATOR', permissions);
/** Outra etapa do mesmo funil da negociação, configurada como etapa de proposta enviada. */
async function configureSentStage(opportunityId: string) {
  const [deal] = await db.select().from(s.crmOpportunities).where(eq(s.crmOpportunities.id, opportunityId));
  const stages = await db.select().from(s.crmPipelineStages)
    .where(and(eq(s.crmPipelineStages.pipelineId, deal.pipelineId), isNull(s.crmPipelineStages.archivedAt))).orderBy(asc(s.crmPipelineStages.position));
  // O funil padrão da captação tem uma etapa só: acrescenta outra para a proposta enviada.
  const other = stages.find((row) => row.id !== deal.stageId);
  const stage = other ?? (await db.insert(s.crmPipelineStages)
    .values({ companyId: seed.companyId, pipelineId: deal.pipelineId, name: 'Proposta enviada', position: Math.max(...stages.map((row) => row.position)) + 1 }).returning())[0];
  await db.insert(s.crmSettings).values({ companyId: seed.companyId, proposalSentStageId: stage.id })
    .onConflictDoUpdate({ target: s.crmSettings.companyId, set: { proposalSentStageId: stage.id } });
  return stage;
}
async function sentProposal(opportunityId: string) {
  const created = await proposals.create(ctx(), createProposalSchema.parse({ opportunityId, items: [item()] }), randomUUID());
  return String(created.proposalId);
}
async function acceptedProposal(opportunityId: string) {
  const id = await sentProposal(opportunityId);
  await proposals.transition(ctx(), id, 'accept', { expectedVersion: (await proposalRow(id)).version }, randomUUID());
  return id;
}
async function failure(promise: Promise<unknown>) {
  try { await promise; } catch (error) { return error; }
  throw new Error('Era esperada uma falha');
}
async function status(promise: Promise<unknown>) {
  try { await promise; } catch (error) { return error instanceof HttpException ? error.getStatus() : isPermissionDenial(error) ? 403 : -1; }
  return 200;
}

describe('caracterização: criar', () => {
  it('por negociação emite, congela o documento e repete o resultado com a mesma chave; outra entrada com a mesma chave dá 409', async () => {
    const lead = await newLead();
    const key = randomUUID();
    const input = createProposalSchema.parse({ opportunityId: lead.opportunityId, items: [item({ quantity: '2.0000' })] });
    const first = await proposals.create(ctx(), input, key);
    expect(first).toMatchObject({ status: 'SENT', totalAmount: '2000.00', proposalCode: expect.stringMatching(/^P-\d{6}$/) });
    const row = await proposalRow(String(first.proposalId));
    expect(row.issuedSnapshot).not.toBeNull();
    expect(row.issuedHash).toMatch(/^[a-f0-9]{64}$/);
    expect(row.sentAt).not.toBeNull();
    expect(await proposals.create(ctx(), input, key)).toEqual(first);
    expect(await status(proposals.create(ctx(), createProposalSchema.parse({ opportunityId: lead.opportunityId, items: [item()] }), key))).toBe(409);
  });

  it('move a negociação para a etapa de proposta enviada quando configurada', async () => {
    const lead = await newLead();
    const stage = await configureSentStage(lead.opportunityId);
    await sentProposal(lead.opportunityId);
    const [deal] = await db.select().from(s.crmOpportunities).where(eq(s.crmOpportunities.id, lead.opportunityId));
    expect(deal.stageId).toBe(stage.id);
    const [moved] = await db.select().from(s.crmActivities).where(and(eq(s.crmActivities.opportunityId, lead.opportunityId), eq(s.crmActivities.kind, 'STAGE_CHANGED')));
    expect(moved.causeReference).toMatch(/^proposal:/);
  });

  it('com lead sem cliente cria o cliente e grava CUSTOMER_LINKED', async () => {
    const lead = await newLead('Lia Cliente');
    await sentProposal(lead.opportunityId);
    const [contact] = await db.select().from(s.crmContacts).where(eq(s.crmContacts.id, lead.leadId));
    expect(contact.customerId).not.toBeNull();
    const [customer] = await db.select().from(s.customers).where(eq(s.customers.id, contact.customerId!));
    expect(customer.name).toBe('Lia Cliente');
    const linked = await db.select().from(s.crmActivities).where(and(eq(s.crmActivities.contactId, lead.leadId), eq(s.crmActivities.kind, 'CUSTOMER_LINKED')));
    expect(linked).toHaveLength(1);
  });

  it('para cliente sem negociação cria entrada e negociação', async () => {
    const [customer] = await db.insert(s.customers).values({ companyId: seed.companyId, name: 'Otto Sem Lead' }).returning();
    const created = await proposals.create(ctx(), createProposalSchema.parse({ customerId: customer.id, createOpportunity: true, items: [item()] }), randomUUID());
    const row = await proposalRow(String(created.proposalId));
    const [entry] = await db.select().from(s.crmLeadEntries).where(eq(s.crmLeadEntries.contactId, row.contactId));
    expect(entry.captureKind).toBe('MANUAL');
    const [deal] = await db.select().from(s.crmOpportunities).where(eq(s.crmOpportunities.id, row.opportunityId));
    expect(deal.primaryServiceId).toBe(service.id);
  });

  it('preço diferente do catálogo sem proposals.change_price é negado; com o preço do catálogo, o mesmo membro cria', async () => {
    const lead = await newLead();
    const userId = await member(['crm.access', 'customers.access', 'services.access', 'proposals.access', 'proposals.manage', 'customers.create']);
    const who = { userId, companyId: seed.companyId };
    const denied = await failure(proposals.create(who, createProposalSchema.parse({ opportunityId: lead.opportunityId, items: [item({ unitPrice: '900.00' })] }), randomUUID()));
    expect(denied).toBeInstanceOf(PermissionDeniedException);
    expect((denied as PermissionDeniedException).permission).toBe('proposals.change_price');
    const created = await proposals.create(who, createProposalSchema.parse({ opportunityId: lead.opportunityId, items: [item()] }), randomUUID());
    expect(created.status).toBe('SENT');
  });

  it('cliente com um lead reaproveita o contato e ganha uma entrada MANUAL; com dois leads exige o contato (422)', async () => {
    const [customer] = await db.insert(s.customers).values({ companyId: seed.companyId, name: 'Cliente Com Lead' }).returning();
    const lead = await newLead('Lead Do Cliente');
    await db.update(s.crmContacts).set({ customerId: customer.id }).where(eq(s.crmContacts.id, lead.leadId));
    const contactsBefore = await db.select({ id: s.crmContacts.id }).from(s.crmContacts).where(eq(s.crmContacts.companyId, seed.companyId));
    const entriesBefore = await db.select().from(s.crmLeadEntries).where(eq(s.crmLeadEntries.contactId, lead.leadId));
    const created = await proposals.create(ctx(), createProposalSchema.parse({ customerId: customer.id, createOpportunity: true, items: [item()] }), randomUUID());
    expect((await proposalRow(String(created.proposalId))).contactId).toBe(lead.leadId);
    expect(await db.select({ id: s.crmContacts.id }).from(s.crmContacts).where(eq(s.crmContacts.companyId, seed.companyId))).toHaveLength(contactsBefore.length);
    const entriesAfter = await db.select().from(s.crmLeadEntries).where(eq(s.crmLeadEntries.contactId, lead.leadId));
    expect(entriesAfter).toHaveLength(entriesBefore.length + 1);
    expect(entriesAfter.filter((row) => row.captureKind === 'MANUAL')).toHaveLength(entriesBefore.filter((row) => row.captureKind === 'MANUAL').length + 1);

    const second = await newLead('Segundo Lead');
    await db.update(s.crmContacts).set({ customerId: customer.id }).where(eq(s.crmContacts.id, second.leadId));
    const ambiguous = await failure(proposals.create(ctx(), createProposalSchema.parse({ customerId: customer.id, createOpportunity: true, items: [item()] }), randomUUID()));
    expect(ambiguous).toBeInstanceOf(HttpException);
    expect((ambiguous as HttpException).getStatus()).toBe(422);
    expect((ambiguous as HttpException).getResponse()).toMatchObject({ code: 'PROPOSAL_CONTACT_REQUIRED' });
  });
});

describe('caracterização: aceitar, recusar e converter', () => {
  it('aceitar e recusar só de SENT; versão velha dá 409', async () => {
    const lead = await newLead();
    const id = await sentProposal(lead.opportunityId);
    const sent = await proposalRow(id);
    expect(await status(proposals.transition(ctx(), id, 'accept', { expectedVersion: sent.version + 1 }, randomUUID()))).toBe(409);
    await proposals.transition(ctx(), id, 'decline', { expectedVersion: sent.version, reason: 'Achou caro' }, randomUUID());
    const declined = await proposalRow(id);
    expect(declined).toMatchObject({ status: 'DECLINED', declineReason: 'Achou caro' });
    expect(await status(proposals.transition(ctx(), id, 'accept', { expectedVersion: declined.version }, randomUUID()))).toBe(409);
    expect(await status(proposals.transition(ctx(), id, 'decline', { expectedVersion: declined.version, reason: 'Outra vez' }, randomUUID()))).toBe(409);
  });

  it('converter cria o rascunho com itens congelados; repetir devolve o mesmo pedido; proposta não aceita dá 409', async () => {
    const lead = await newLead();
    const notAccepted = await sentProposal(lead.opportunityId);
    expect(await status(proposals.convert(ctx(), notAccepted, { expectedVersion: (await proposalRow(notAccepted)).version }, randomUUID(), await actor()))).toBe(409);
    const id = await acceptedProposal(lead.opportunityId);
    const version = (await proposalRow(id)).version;
    // O cadastro muda depois do aceite: o pedido precisa refletir o documento congelado, não o serviço atual.
    await db.update(s.services).set({ name: 'Consultoria renomeada', unitLabel: 'HR', nationalTaxCode: '020202' }).where(eq(s.services.id, service.id));
    const key = randomUUID();
    const first = await proposals.convert(ctx(), id, { expectedVersion: version }, key, await actor());
    expect(first).toMatchObject({ status: 'ACCEPTED', saleStatus: 'DRAFT', orderCode: expect.stringMatching(/^\d{5}$/) });
    const [sale] = await db.select().from(s.sales).where(eq(s.sales.id, String(first.saleId)));
    expect(sale).toMatchObject({ sourceProposalId: id, status: 'DRAFT' });
    const items = await db.select().from(s.saleItems).where(eq(s.saleItems.saleId, sale.id));
    expect(items.map((row) => [row.serviceNameSnapshot, row.unitLabelSnapshot, row.nationalTaxCodeSnapshot])).toEqual([['Consultoria', 'UN', null]]);
    expect(sale.requestHash).toBe(commandHash({ proposalId: id, issuedHash: (await proposalRow(id)).issuedHash }));
    expect(await db.select().from(s.saleInstallments).where(eq(s.saleInstallments.saleId, sale.id))).toHaveLength(0);
    const again = await proposals.convert(ctx(), id, { expectedVersion: version }, randomUUID(), await actor());
    expect(again.saleId).toBe(first.saleId);
    expect((await proposalRow(id)).status).toBe('ACCEPTED');
  });
});

describe('createDraftRetryingInTx com origem de proposta', () => {
  it('repassa sourceProposalId, requestHash e os itens congelados', async () => {
    const lead = await newLead();
    const created = await proposals.create(ctx(), createProposalSchema.parse({ opportunityId: lead.opportunityId, items: [item({ description: 'Escopo combinado' })] }), randomUUID());
    const id = String(created.proposalId);
    const snapshot = (await proposalRow(id)).issuedSnapshot as unknown as ProposalSnapshot;
    const who = await actor();
    const salesService = app.get(SalesService);
    const sale = await db.transaction((tx) => salesService.createDraftRetryingInTx(tx as unknown as SalesTx, who, randomUUID(), {
      customerId: snapshot.recipient.customerId, installments: [],
      items: snapshot.items.map((i) => ({ serviceId: i.serviceId, quantity: i.quantity, unitPrice: i.unitPrice, discountAmount: i.discountAmount, description: 'Outro texto' })),
    }, 'test:retrying', { sourceProposalId: id, requestHash: 'a'.repeat(64), frozenItems: snapshot.items }));
    expect(sale).toMatchObject({ sourceProposalId: id, requestHash: 'a'.repeat(64), status: 'DRAFT' });
    const [row] = await db.select().from(s.saleItems).where(eq(s.saleItems.saleId, sale.id));
    expect(row.descriptionSnapshot).toBe('Escopo combinado');
  });

  it('sem opções mantém o comportamento atual (sem proposta e com hash calculado)', async () => {
    const [customer] = await db.insert(s.customers).values({ companyId: seed.companyId, name: 'Rita Venda' }).returning();
    const who = await actor();
    const salesService = app.get(SalesService);
    const sale = await db.transaction((tx) => salesService.createDraftRetryingInTx(tx as unknown as SalesTx, who, randomUUID(), {
      customerId: customer.id, installments: [], items: [{ serviceId: service.id, quantity: '1.0000', unitPrice: '1000.00', discountAmount: '0.00' }],
    }, 'test:retrying'));
    expect(sale.sourceProposalId).toBeNull();
    expect(sale.requestHash).toMatch(/^[a-f0-9]{64}$/);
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
const sorted = (rows: unknown[]) => rows.map((row) => JSON.stringify(row)).sort();
/** Tudo o que a proposta e a conversão gravam para a empresa (Spec INV-1, mais o histórico de situação do pedido). */
async function snapshot(companyId: string) {
  const tables = await Promise.all([
    db.select().from(s.crmProposals).where(eq(s.crmProposals.companyId, companyId)),
    db.select().from(s.crmProposalItems).where(eq(s.crmProposalItems.companyId, companyId)),
    db.select().from(s.crmProposalEvents).where(eq(s.crmProposalEvents.companyId, companyId)),
    db.select().from(s.crmProposalCommands).where(eq(s.crmProposalCommands.companyId, companyId)),
    db.select().from(s.crmProposalCounters).where(eq(s.crmProposalCounters.companyId, companyId)),
    db.select().from(s.crmActivities).where(eq(s.crmActivities.companyId, companyId)),
    db.select().from(s.crmOpportunities).where(eq(s.crmOpportunities.companyId, companyId)),
    db.select().from(s.crmContacts).where(eq(s.crmContacts.companyId, companyId)),
    db.select().from(s.crmLeadEntries).where(eq(s.crmLeadEntries.companyId, companyId)),
    db.select().from(s.customers).where(eq(s.customers.companyId, companyId)),
    db.select().from(s.sales).where(eq(s.sales.companyId, companyId)),
    db.select().from(s.saleItems).where(eq(s.saleItems.companyId, companyId)),
    db.select().from(s.saleInstallments).where(eq(s.saleInstallments.companyId, companyId)),
    db.select().from(s.saleOrderCodes).where(eq(s.saleOrderCodes.companyId, companyId)),
    db.select().from(s.saleStatusHistory).where(eq(s.saleStatusHistory.companyId, companyId)),
  ]);
  return JSON.stringify(tables.map(sorted));
}

describe('INV-1: ensaio não grava', () => {
  it('createInTx (lead sem cliente, etapa configurada) devolve o resultado e não deixa nada', async () => {
    const lead = await newLead('Ina Ensaio');
    await configureSentStage(lead.opportunityId);
    const before = await snapshot(seed.companyId);
    const result = await rolledBack((tx) => proposals.createInTx(tx, ctx(), createProposalSchema.parse({ opportunityId: lead.opportunityId, items: [item()] }), randomUUID()));
    expect(result).toMatchObject({ status: 'SENT', totalAmount: '1000.00' });
    expect(await snapshot(seed.companyId)).toBe(before);
  });

  it('createInTx para cliente sem negociação não deixa lead, entrada nem negociação', async () => {
    const [customer] = await db.insert(s.customers).values({ companyId: seed.companyId, name: 'Ivo Sem Lead' }).returning();
    const before = await snapshot(seed.companyId);
    await rolledBack((tx) => proposals.createInTx(tx, ctx(), createProposalSchema.parse({ customerId: customer.id, createOpportunity: true, items: [item()] }), randomUUID()));
    expect(await snapshot(seed.companyId)).toBe(before);
  });

  it('transitionInTx (aceite e recusa) não deixa nada', async () => {
    const lead = await newLead();
    const id = await sentProposal(lead.opportunityId);
    const version = (await proposalRow(id)).version;
    const before = await snapshot(seed.companyId);
    expect(await rolledBack((tx) => proposals.transitionInTx(tx, ctx(), id, 'accept', { expectedVersion: version }, randomUUID()))).toMatchObject({ status: 'ACCEPTED' });
    expect(await rolledBack((tx) => proposals.transitionInTx(tx, ctx(), id, 'decline', { expectedVersion: version, reason: 'Teste' }, randomUUID()))).toMatchObject({ status: 'DECLINED' });
    expect(await snapshot(seed.companyId)).toBe(before);
  });

  it('convertInTx cria o rascunho dentro da transação e não deixa nada', async () => {
    const lead = await newLead();
    const id = await acceptedProposal(lead.opportunityId);
    const version = (await proposalRow(id)).version;
    const who = await actor();
    const before = await snapshot(seed.companyId);
    const result = await rolledBack((tx) => proposals.convertInTx(tx, ctx(), id, { expectedVersion: version }, randomUUID(), who));
    expect(result).toMatchObject({ saleStatus: 'DRAFT', orderCode: expect.stringMatching(/^\d{5}$/) });
    expect(await snapshot(seed.companyId)).toBe(before);
  });
});

describe('autoria NERO (D12)', () => {
  const neroCtx = (key: string) => ({ ...ctx(), actorType: 'NERO' as const, causeReference: `nero:${key}` });

  it('criar pelo Nero: eventos e atividades NERO; atividade com a causa do Nero e o eventId; etapa mantém proposal:<id>', async () => {
    const lead = await newLead('Nara Nero');
    await configureSentStage(lead.opportunityId);
    const key = randomUUID();
    const result = await db.transaction((tx) => proposals.createInTx(tx as unknown as CrmTx, neroCtx(key), createProposalSchema.parse({ opportunityId: lead.opportunityId, items: [item()] }), key));
    const id = String(result.proposalId);
    const events = await db.select().from(s.crmProposalEvents).where(eq(s.crmProposalEvents.proposalId, id));
    expect(events.map((event) => event.eventType).sort()).toEqual(['CREATED', 'SENT']);
    for (const event of events) expect(event).toMatchObject({ actorType: 'NERO', actorUserId: seed.ownerId });
    const proposalActivities = await db.select().from(s.crmActivities).where(eq(s.crmActivities.proposalId, id));
    expect(proposalActivities.map((row) => row.kind).sort()).toEqual(['PROPOSAL_CREATED', 'PROPOSAL_SENT']);
    for (const row of proposalActivities) {
      expect(row).toMatchObject({ actorType: 'NERO', actorUserId: seed.ownerId, causeReference: `nero:${key}` });
      expect(events.map((event) => event.id)).toContain((row.changes as { eventId: string }).eventId);
    }
    const [linked] = await db.select().from(s.crmActivities).where(and(eq(s.crmActivities.contactId, lead.leadId), eq(s.crmActivities.kind, 'CUSTOMER_LINKED')));
    expect(linked).toMatchObject({ actorType: 'NERO', actorUserId: seed.ownerId, causeReference: `nero:${key}` });
    const [stage] = await db.select().from(s.crmActivities).where(and(eq(s.crmActivities.opportunityId, lead.opportunityId), eq(s.crmActivities.kind, 'STAGE_CHANGED')));
    expect(stage).toMatchObject({ actorType: 'NERO', actorUserId: seed.ownerId, causeReference: `proposal:${id}` });
  });

  it('cliente sem negociação pelo Nero: entrada com origem NERO e a chave da operação', async () => {
    const [customer] = await db.insert(s.customers).values({ companyId: seed.companyId, name: 'Noel Cliente' }).returning();
    const key = randomUUID();
    const result = await db.transaction((tx) => proposals.createInTx(tx as unknown as CrmTx, neroCtx(key), createProposalSchema.parse({ customerId: customer.id, createOpportunity: true, items: [item()] }), key));
    const row = await proposalRow(String(result.proposalId));
    const [entry] = await db.select().from(s.crmLeadEntries).where(eq(s.crmLeadEntries.contactId, row.contactId));
    expect(entry).toMatchObject({ captureKind: 'NERO', sourceNamespace: 'nero:action', sourceEventId: key });
  });

  it('aceite e conversão pelo Nero também ficam com ator NERO', async () => {
    const lead = await newLead();
    const id = await sentProposal(lead.opportunityId);
    const accept = randomUUID(), convert = randomUUID();
    await db.transaction((tx) => proposals.transitionInTx(tx as unknown as CrmTx, neroCtx(accept), id, 'accept', { expectedVersion: 2 }, accept));
    const who = await actor();
    await db.transaction((tx) => proposals.convertInTx(tx as unknown as CrmTx, neroCtx(convert), id, { expectedVersion: 3 }, convert, who));
    const events = await db.select().from(s.crmProposalEvents).where(and(eq(s.crmProposalEvents.proposalId, id), eq(s.crmProposalEvents.actorType, 'NERO')));
    expect(events.map((event) => event.eventType).sort()).toEqual(['ACCEPTED', 'SALE_DRAFT_CREATED']);
  });

  it('pelo site continua USER, com a causa proposal-event:<id>', async () => {
    const lead = await newLead();
    const id = await sentProposal(lead.opportunityId);
    for (const event of await db.select().from(s.crmProposalEvents).where(eq(s.crmProposalEvents.proposalId, id))) expect(event.actorType).toBe('USER');
    for (const row of await db.select().from(s.crmActivities).where(eq(s.crmActivities.proposalId, id))) {
      expect(row.causeReference).toBe(`proposal-event:${(row.changes as { eventId: string }).eventId}`);
    }
  });
});
