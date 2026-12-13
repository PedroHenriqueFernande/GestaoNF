import { withCallerContext, type InContext } from './rls/context-kit.js';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { INestApplicationContext } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import * as s from '@gestaonf/database/schema';
import { CrmModule } from '../src/crm/crm.module.js';
import { LeadCaptureService, type FormCapture } from '../src/crm/lead-capture.service.js';
import { createLeadSchema } from '../src/crm/crm.schemas.js';
import { createContext, createTestDatabase, seedCompany } from './helpers/crm-test-env.js';

let env: Awaited<ReturnType<typeof createTestDatabase>>;
let app: INestApplicationContext;
let capture: InContext<LeadCaptureService>;
let seed: Awaited<ReturnType<typeof seedCompany>>;
let formId: string;

beforeAll(async () => {
  env = await createTestDatabase('capture_form');
  await env.migrate();
  app = await createContext(env.db, CrmModule);
  capture = withCallerContext(app.get(LeadCaptureService));
});

afterAll(async () => {
  try {
    await app?.close();
  } finally {
    await env?.drop();
  }
});

beforeEach(async () => {
  seed = await seedCompany(env.db);
  const [form] = await env.db.insert(s.crmForms).values({
    companyId: seed.companyId,
    name: 'Campanha Black Friday',
    slug: `bf-${randomUUID().slice(0, 8)}`,
    fields: [],
    commandNamespace: 'teste',
    idempotencyKey: randomUUID(),
    requestHash: 'a'.repeat(64),
  }).returning();
  formId = form.id;
});

function input(candidateContactId?: string): FormCapture {
  return {
    companyId: seed.companyId,
    formId,
    formName: 'Campanha Black Friday',
    candidateContactId,
    profile: { name: 'Lia', email: 'lia@example.test', phone: '11 98888-1111', phoneKey: '5511988881111' },
    utm: { utmSource: 'instagram' },
    formResponse: { formVersion: 1, answers: [], consent: { text: 'Consentimento', acceptedAt: new Date().toISOString(), privacyPolicyUrl: null } },
    key: randomUUID(),
    hash: 'b'.repeat(64),
  };
}

function createManualLead(name: string) {
  const input = createLeadSchema.parse({ lead: { name, phone: '+55 (11) 98888-1111' } });
  return capture.create({ userId: seed.ownerId, companyId: seed.companyId }, input, randomUUID());
}

describe('captação de formulário na transação do chamador', () => {
  it('cria contato, entrada FORM, card e histórico de integração', async () => {
    const submission = input();
    const result = await env.db.transaction((tx) => capture.captureFormInTx(tx, submission));
    expect(result.contactReused).toBe(false);
    const [contact] = await env.db.select().from(s.crmContacts).where(eq(s.crmContacts.id, result.leadId));
    const [entry] = await env.db.select().from(s.crmLeadEntries).where(eq(s.crmLeadEntries.id, result.entryId));
    const [card] = await env.db.select().from(s.crmOpportunities).where(eq(s.crmOpportunities.id, result.opportunityId));
    expect(contact).toMatchObject({ name: 'Lia', email: 'lia@example.test', phoneKey: '5511988881111', assignedUserId: null, createdByUserId: null });
    expect(entry).toMatchObject({
      captureKind: 'FORM', formId, actorUserId: null, commandNamespace: `form:${formId}`,
      utmSource: 'instagram', sourceLabel: null, formResponse: submission.formResponse,
      submittedContact: { name: 'Lia', email: 'lia@example.test', phone: '11 98888-1111' },
    });
    expect(card).toMatchObject({
      title: 'Campanha Black Friday', commercialStatus: 'NEW', assignedUserId: null, primaryServiceId: null, createdByUserId: null,
    });
    const [stage] = await env.db.select().from(s.crmPipelineStages).where(eq(s.crmPipelineStages.id, card.stageId));
    expect(stage).toMatchObject({ name: 'Novo lead', isEntry: true });
    const activities = await env.db.select().from(s.crmActivities).where(eq(s.crmActivities.contactId, result.leadId));
    expect(activities.map(({ kind }) => kind).sort()).toEqual(['CONTACT_CREATED', 'ENTRY_RECEIVED', 'OPPORTUNITY_CREATED']);
    for (const activity of activities) {
      expect(activity).toMatchObject({ actorType: 'INTEGRATION', actorUserId: null, causeReference: `form:${formId}` });
    }
    expect(activities.find(({ kind }) => kind === 'ENTRY_RECEIVED')?.changes).toEqual({ captureKind: 'FORM', formId });
  });

  it('reaproveita candidato ativo sem alterar o contato', async () => {
    const manual = await createManualLead('Lia original');
    const [before] = await env.db.select().from(s.crmContacts).where(eq(s.crmContacts.id, manual.leadId));
    const result = await env.db.transaction((tx) => capture.captureFormInTx(tx, input(manual.leadId)));
    expect(result).toMatchObject({ leadId: manual.leadId, contactReused: true });
    const [after] = await env.db.select().from(s.crmContacts).where(eq(s.crmContacts.id, manual.leadId));
    expect(after).toEqual(before);
    const activities = await env.db.select().from(s.crmActivities).where(eq(s.crmActivities.contactId, manual.leadId));
    expect(activities.filter(({ actorType }) => actorType === 'INTEGRATION').map(({ kind }) => kind).sort())
      .toEqual(['ENTRY_RECEIVED', 'OPPORTUNITY_CREATED']);
  });

  it('cria outro contato se o candidato foi arquivado', async () => {
    const manual = await createManualLead('Arquivada');
    await env.db.update(s.crmContacts).set({ archivedAt: new Date() }).where(eq(s.crmContacts.id, manual.leadId));
    const result = await env.db.transaction((tx) => capture.captureFormInTx(tx, input(manual.leadId)));
    expect(result.contactReused).toBe(false);
    expect(result.leadId).not.toBe(manual.leadId);
  });
});
