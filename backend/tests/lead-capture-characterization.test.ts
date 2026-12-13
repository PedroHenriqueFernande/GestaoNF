import { withCallerContext, type InContext } from './rls/context-kit.js';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { INestApplicationContext } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import * as s from '@gestaonf/database/schema';
import { CrmModule } from '../src/crm/crm.module.js';
import { LeadCaptureService } from '../src/crm/lead-capture.service.js';
import { createEntrySchema, createLeadSchema } from '../src/crm/crm.schemas.js';
import { createContext, createTestDatabase, seedCompany } from './helpers/crm-test-env.js';

let env: Awaited<ReturnType<typeof createTestDatabase>>;
let app: INestApplicationContext;
let capture: InContext<LeadCaptureService>;
let seed: Awaited<ReturnType<typeof seedCompany>>;

const ctx = () => ({ userId: seed.ownerId, companyId: seed.companyId });

beforeAll(async () => {
  env = await createTestDatabase('capture_char');
  await env.migrate();
  vi.stubEnv('JWT_SECRET', 'crm-capture-isolated-test-secret-with-32-characters');
  app = await createContext(env.db, CrmModule);
  capture = withCallerContext(app.get(LeadCaptureService));
});

afterAll(async () => {
  try {
    await app?.close();
  } finally {
    vi.unstubAllEnvs();
    await env?.drop();
  }
});

beforeEach(async () => {
  seed = await seedCompany(env.db);
});

describe('captação manual (caracterização)', () => {
  it('cria contato, entrada MANUAL, card NEW e três atividades USER', async () => {
    const input = createLeadSchema.parse({ lead: { name: 'Ana', email: 'ANA@X.COM ', phone: '(11) 98888-7777' } });
    const result = await capture.create(ctx(), input, randomUUID());

    const [contact] = await env.db.select().from(s.crmContacts).where(eq(s.crmContacts.id, result.leadId));
    expect(contact).toMatchObject({
      email: 'ana@x.com',
      phoneKey: '5511988887777',
      assignedUserId: seed.ownerId,
      createdByUserId: seed.ownerId,
    });
    const [entry] = await env.db.select().from(s.crmLeadEntries).where(eq(s.crmLeadEntries.id, result.entryId));
    expect(entry).toMatchObject({
      contactId: result.leadId,
      captureKind: 'MANUAL',
      actorUserId: seed.ownerId,
      commandNamespace: `manual:lead:${seed.ownerId}`,
    });
    const [opportunity] = await env.db.select().from(s.crmOpportunities).where(eq(s.crmOpportunities.id, result.opportunityId));
    expect(opportunity).toMatchObject({
      contactId: result.leadId,
      originEntryId: result.entryId,
      commercialStatus: 'NEW',
      title: 'Atendimento de Ana',
      assignedUserId: seed.ownerId,
    });
    const activities = await env.db.select().from(s.crmActivities).where(eq(s.crmActivities.contactId, result.leadId));
    expect(activities.map(({ kind, actorType, actorUserId }) => [kind, actorType, actorUserId].join('|')).sort())
      .toEqual(['CONTACT_CREATED', 'ENTRY_RECEIVED', 'OPPORTUNITY_CREATED'].map((kind) => `${kind}|USER|${seed.ownerId}`));
  });

  it('devolve os mesmos IDs para repetição idêntica e recusa reutilização da chave com outro corpo', async () => {
    const key = randomUUID();
    const input = createLeadSchema.parse({ lead: { name: 'Bia' } });
    const [first, second] = await Promise.all([capture.create(ctx(), input, key), capture.create(ctx(), input, key)]);
    expect(second).toEqual(first);
    const changed = createLeadSchema.parse({ lead: { name: 'Outra' } });
    await expect(capture.create(ctx(), changed, key)).rejects.toMatchObject({ status: 409 });
  });

  it('cria entrada e card para o contato existente, sem duplicar o contato', async () => {
    const first = await capture.create(ctx(), createLeadSchema.parse({ lead: { name: 'Caio' } }), randomUUID());
    const second = await capture.addEntry(ctx(), first.leadId, createEntrySchema.parse({}), randomUUID());
    expect(second.leadId).toBe(first.leadId);
    expect(second.entryId).not.toBe(first.entryId);
    expect(second.opportunityId).not.toBe(first.opportunityId);
    expect(await env.db.select().from(s.crmContacts).where(eq(s.crmContacts.companyId, seed.companyId))).toHaveLength(1);
  });

  it('compõe a captação na transação do chamador, como no caminho de propostas', async () => {
    const input = createLeadSchema.parse({ lead: { name: 'Davi' } });
    const result = await env.db.transaction((tx) => capture.captureInTx(ctx(), input, randomUUID(), tx));
    const [opportunity] = await env.db.select().from(s.crmOpportunities).where(eq(s.crmOpportunities.id, result.opportunityId));
    expect(opportunity).toMatchObject({ contactId: result.leadId, originEntryId: result.entryId });
  });

  it('reverte contato, entrada, card e histórico quando o chamador aborta a transação', async () => {
    const input = createLeadSchema.parse({ lead: { name: 'Elisa' } });
    const callerError = new Error('Falha após a captação');
    await expect(env.db.transaction(async (tx) => {
      await capture.captureInTx(ctx(), input, randomUUID(), tx);
      throw callerError;
    })).rejects.toBe(callerError);

    const { companyId } = seed;
    const [contacts, entries, opportunities, activities] = await Promise.all([
      env.db.select().from(s.crmContacts).where(eq(s.crmContacts.companyId, companyId)),
      env.db.select().from(s.crmLeadEntries).where(eq(s.crmLeadEntries.companyId, companyId)),
      env.db.select().from(s.crmOpportunities).where(eq(s.crmOpportunities.companyId, companyId)),
      env.db.select().from(s.crmActivities).where(eq(s.crmActivities.companyId, companyId)),
    ]);
    expect(contacts).toHaveLength(0);
    expect(entries).toHaveLength(0);
    expect(opportunities).toHaveLength(0);
    expect(activities).toHaveLength(0);
  });
});
