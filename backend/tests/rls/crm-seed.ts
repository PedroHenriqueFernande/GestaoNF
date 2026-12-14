// backend/tests/rls/crm-seed.ts
// Spec RLS 04, Tarefa 8: matriz A, A2 (mesmo titular) e B nas 20 tabelas do CRM, gravada pelos caminhos do produto como gestaonf_app
// (serviços com contexto e HTTP público), mais o volume do F7. Só clientes, serviços, o logo e o membro entram pelo administrador.
import 'reflect-metadata';
import { createHash, randomUUID } from 'node:crypto';
import { Module } from '@nestjs/common';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { eq } from 'drizzle-orm';
import sharp from 'sharp';
import type { Sql } from 'postgres';
import { expect, vi } from 'vitest';
import * as s from '@gestaonf/database/schema';
import { AuthModule } from '../../src/auth/auth.module.js';
import { PublicRequestExceptionFilter } from '../../src/common/public-request-exception.filter.js';
import { registerPublicRequestHandling, registerPublicRouteLimits } from '../../src/common/public-routes.js';
import { CompaniesModule } from '../../src/companies/companies.module.js';
import { CrmModule } from '../../src/crm/crm.module.js';
import { createLeadSchema } from '../../src/crm/crm.schemas.js';
import { createFormSchema } from '../../src/crm/form.schemas.js';
import { FormsService } from '../../src/crm/forms.service.js';
import { LeadCaptureService } from '../../src/crm/lead-capture.service.js';
import { MeetingReminderService } from '../../src/crm/meeting-reminder.service.js';
import { createMeetingSchema } from '../../src/crm/meeting.schemas.js';
import { MeetingsService } from '../../src/crm/meetings.service.js';
import { createProposalSchema } from '../../src/crm/proposal.schemas.js';
import { ProposalsService } from '../../src/crm/proposals.service.js';
import { ReportsModule } from '../../src/reports/reports.module.js';
import { AUTH_TEST_SECRET, issueTokensAtCurrentVersion } from '../helpers/auth-test-kit.js';
import { createHttpApp, seedMember, type TestDb } from '../helpers/crm-test-env.js';
import { withCallerContext } from './context-kit.js';
import { seedPilot, seedSiblingCompany, type PilotCompany } from './pilot-seed.js';
import { cloneRows } from './volume-kit.js';

@Module({ imports: [AuthModule, CrmModule, CompaniesModule, ReportsModule] })
export class CrmFeature {}

export const CRM_TABLES = ['crm_contacts', 'crm_pipelines', 'crm_pipeline_stages', 'crm_forms', 'crm_lead_entries', 'crm_opportunities',
  'crm_settings', 'crm_meetings', 'crm_meeting_participants', 'crm_meeting_reminder_rules', 'crm_meeting_reminder_occurrences',
  'crm_meeting_events', 'crm_proposal_counters', 'crm_proposals', 'crm_proposal_items', 'crm_proposal_events', 'crm_proposal_commands',
  'crm_activities', 'user_notifications', 'company_logo_files'] as const;

const FIXED_FIELDS = [{ id: 'name', system: true, label: 'Nome' }, { id: 'phone', system: true, label: 'Telefone' }, { id: 'email', system: true, label: 'E-mail' }];
/** Todos os lembretes do seed vencem às 12:30Z e nenhuma reunião começou ainda (13:00Z e 14:00Z): a entrega é DELIVERED nas três. */
export const SEED_REMINDER_NOW = new Date('2030-01-15T12:31:00.000Z');

type TestEnv = { db: TestDb; client: Sql };
export type CrmFlow = { companyId: string; contactId: string; opportunityId: string; formId: string; formSlug: string; meetingId: string; proposalId: string; tag: string };

/** Logo ACTIVE pelo administrador (cópia de `attachLogo` de public-forms-http.test.ts). */
async function attachLogo(db: TestDb, companyId: string, ownerId: string) {
  const id = randomUUID(), prefix = `company-logos/${companyId}/${id}`;
  const image = await sharp({ create: { width: 128, height: 128, channels: 3, background: '#f09455' } }).webp().toBuffer();
  await db.insert(s.companyLogoFiles).values({
    id, companyId, createdByUserId: ownerId, requestKey: randomUUID(), requestHash: 'a'.repeat(64), inputMimeType: 'image/webp', expectedBytes: image.length,
    mimeType: 'image/webp', sizeBytes: image.length, width: 128, height: 128, sha256: createHash('sha256').update(image).digest('hex'),
    thumbSizeBytes: image.length, thumbWidth: 128, thumbHeight: 128, bucket: 'bucket-sintetico-privado',
    stagingKey: `uploads/${prefix}`, objectKey: `${prefix}/logo.webp`, thumbObjectKey: `${prefix}/logo-128.webp`,
    status: 'ACTIVE', uploadExpiresAt: new Date(), readyAt: new Date(),
  });
  await db.update(s.companies).set({ logoId: id }).where(eq(s.companies.id, companyId));
}

/** Fluxos de produto de uma empresa: lead, formulário com envio público, reunião com lembrete, proposta enviada e logo. */
async function flows(app: NestFastifyApplication, db: TestDb, company: { companyId: string; ownerId: string; serviceId: string }, tag: string, hour: string, reminder: number, ip: string): Promise<CrmFlow> {
  const ctx = { userId: company.ownerId, companyId: company.companyId };
  const leads = withCallerContext(app.get(LeadCaptureService)), forms = withCallerContext(app.get(FormsService));
  const meetings = withCallerContext(app.get(MeetingsService)), proposals = withCallerContext(app.get(ProposalsService));
  const lead = await leads.create(ctx, createLeadSchema.parse({ lead: { name: `Contato ${tag}-MARCA`, email: `contato-${randomUUID()}@example.test` },
    interest: { primaryServiceId: company.serviceId } }), randomUUID());
  const formSlug = `captacao-${randomUUID().slice(0, 8)}`;
  const form = await forms.create(ctx, createFormSchema.parse({ name: `Formulário ${tag}`, slug: formSlug, fields: FIXED_FIELDS }), randomUUID());
  const view = await app.inject({ method: 'GET', url: `/public/forms/${formSlug}` });
  expect(view.statusCode, `formulário público de ${tag}`).toBe(200);
  const submission = await app.inject({ method: 'POST', url: `/public/forms/${formSlug}/submissions`, payload: JSON.stringify({
    formVersion: form.version, consent: true, consentVersion: view.json<{ consentVersion: string }>().consentVersion,
    answers: { name: `Visitante ${tag}-MARCA`, phone: '11988881111', email: `visitante-${randomUUID()}@example.test` } }),
  headers: { 'content-type': 'application/json', 'idempotency-key': randomUUID(), 'x-forwarded-for': ip } });
  expect(submission.statusCode, `envio público de ${tag}`).toBeLessThan(300);
  // Reunião em 15/01/2030, com lembrete às 12:30Z; A2 começa uma hora depois (mesmo titular de A) e avisa 90 minutos antes.
  const meeting = await meetings.create(ctx, createMeetingSchema.parse({ contactId: lead.leadId, opportunityId: lead.opportunityId,
    startsAt: `2030-01-15T${hour}:00:00-03:00`, endsAt: `2030-01-15T${String(Number(hour) + 1).padStart(2, '0')}:00:00-03:00`, reminderMinutes: [reminder],
    participants: [{ kind: 'CONTACT', contactId: lead.leadId }], allowConflict: false }), randomUUID());
  const proposal = await proposals.create(ctx, createProposalSchema.parse({ opportunityId: lead.opportunityId, items: [
    { serviceId: company.serviceId, quantity: '1.0000', unitPrice: '1000.00' }, { serviceId: company.serviceId, quantity: '2.0000', unitPrice: '500.00' }] }), randomUUID());
  // `create` já emite a proposta (proposals.service.ts, createWork -> issue): ela nasce SENT, com o documento congelado e o evento de envio.
  const [issued] = await db.select({ status: s.crmProposals.status, sentAt: s.crmProposals.sentAt, hash: s.crmProposals.issuedHash })
    .from(s.crmProposals).where(eq(s.crmProposals.id, String(proposal.proposalId)));
  expect(issued, `proposta emitida de ${tag}`).toMatchObject({ status: 'SENT', sentAt: expect.any(Date), hash: expect.stringMatching(/^[a-f0-9]{64}$/) });
  await attachLogo(db, company.companyId, company.ownerId);
  return { companyId: company.companyId, contactId: String(lead.leadId), opportunityId: String(lead.opportunityId), formId: form.id, formSlug,
    meetingId: String(meeting.meetingId), proposalId: String(proposal.proposalId), tag };
}

/** A e A2 (mesmo titular, `owner`) e B (outra contratação, `ownerB`), cada uma com os dados das 20 tabelas. O app fica aberto até `close()`. */
export async function seedCrm(env: TestEnv) {
  vi.stubEnv('JWT_SECRET', AUTH_TEST_SECRET);
  const pilot = await seedPilot(env.db);
  const a2Id = await seedSiblingCompany(env.db, pilot.a);
  const [a2Service] = await env.db.select().from(s.services).where(eq(s.services.companyId, a2Id));
  const app = await createHttpApp(env.db, CrmFeature, (instance) => {
    const adapter = instance.getHttpAdapter();
    registerPublicRouteLimits(adapter.getInstance());
    registerPublicRequestHandling(adapter.getInstance());
    instance.useGlobalFilters(new PublicRequestExceptionFilter(adapter));
  });
  const owner = pilot.a.ownerId, ownerB = pilot.b.ownerId;
  const company = (c: PilotCompany) => ({ companyId: c.companyId, ownerId: c.ownerId, serviceId: c.serviceId });
  const flowA = await flows(app, env.db, company(pilot.a), 'Empresa A', '10', 30, '203.0.113.21');
  const flowA2 = await flows(app, env.db, { companyId: a2Id, ownerId: owner, serviceId: a2Service.id }, 'Empresa A2', '11', 90, '203.0.113.22');
  const flowB = await flows(app, env.db, company(pilot.b), 'Empresa B', '10', 30, '203.0.113.23');
  // Notificações: o varredor atravessa as três empresas e entrega uma por reunião.
  const stats = await app.get(MeetingReminderService).dispatchDue(SEED_REMINDER_NOW);
  expect(stats.delivered).toBe(3);
  // Segundo usuário de A (T-R6), sem acesso a outras empresas.
  const member = await seedMember(env.db, pilot.a, 'COLLABORATOR', ['crm.access', 'customers.access', 'services.access', 'proposals.access']);
  const token = (await issueTokensAtCurrentVersion(app, owner)).accessToken, tokenB = (await issueTokensAtCurrentVersion(app, ownerB)).accessToken;
  return { a: pilot.a.companyId, a2: a2Id, b: pilot.b.companyId, owner, ownerB, member, flowA, flowA2, flowB,
    formA: { id: flowA.formId, slug: flowA.formSlug }, formB: { id: flowB.formId, slug: flowB.formSlug },
    proposalA: flowA.proposalId, proposalB: flowB.proposalId, meetingA: flowA.meetingId, meetingB: flowB.meetingId, token, tokenB, app,
    close: () => app.close() };
}

export async function assertCrmCoverage(client: Sql, companies: string[]) {
  for (const table of CRM_TABLES) {
    const rows = await client.unsafe(`select company_id::text as id from public."${table}" where company_id = any($1::uuid[]) group by 1`, [companies]);
    expect(rows.map((row) => row.id).sort(), table).toEqual([...companies].sort());
  }
}

/**
 * Spec 04, R10: ~8,5 mil contatos (A 1500, A2 1000, B 6000), cada um com a árvore do contato-modelo (lead, oportunidade, reunião com filhos,
 * proposta com filhos e atividades), e VACUUM ANALYZE. FKs desligadas só no seed (superusuário local); os IDs dos filhos são
 * md5(novo contato || id antigo), o que preserva as FKs por construção. Chaves únicas ganham o sufixo do número da cópia.
 */
export async function seedCrmVolume(client: Sql, plan: { companyId: string; contactId: string; copies: number }[]) {
  await client.begin(async (tx) => {
    await tx`set local session_replication_role = replica`;
    for (const { companyId, contactId, copies } of plan) {
      void companyId;
      await tx`create temp table vol on commit drop as select gen_random_uuid() as id, g as n from generate_series(1, ${copies}) g`;
      const remap = (col: string) => `md5(v.id::text || r.${col}::text)::uuid`;
      const suffix = (col: string) => `r.${col} || '-' || v.n`;
      const meetings = `select id from crm_meetings where contact_id = '${contactId}'`, proposals = `select id from crm_proposals where contact_id = '${contactId}'`;
      await cloneRows(tx, 'crm_contacts', `vol v join crm_contacts r on r.id = '${contactId}'`, { id: 'v.id' });
      await cloneRows(tx, 'crm_lead_entries', `vol v join crm_lead_entries r on r.contact_id = '${contactId}'`,
        { id: remap('id'), contact_id: 'v.id', idempotency_key: suffix('idempotency_key'), source_event_id: suffix('source_event_id') });
      await cloneRows(tx, 'crm_opportunities', `vol v join crm_opportunities r on r.contact_id = '${contactId}'`,
        { id: remap('id'), contact_id: 'v.id', origin_entry_id: remap('origin_entry_id') });
      await cloneRows(tx, 'crm_meetings', `vol v join crm_meetings r on r.contact_id = '${contactId}'`,
        { id: remap('id'), contact_id: 'v.id', opportunity_id: remap('opportunity_id'), idempotency_key: suffix('idempotency_key') });
      for (const table of ['crm_meeting_participants', 'crm_meeting_reminder_rules', 'crm_meeting_events']) {
        const overrides: Record<string, string> = { id: remap('id'), meeting_id: remap('meeting_id') };
        if (table !== 'crm_meeting_reminder_rules') overrides.contact_id = 'v.id';
        if (table === 'crm_meeting_events') overrides.opportunity_id = remap('opportunity_id');
        await cloneRows(tx, table, `vol v join ${table} r on r.meeting_id in (${meetings})`, overrides);
      }
      await cloneRows(tx, 'crm_meeting_reminder_occurrences', `vol v join crm_meeting_reminder_occurrences r on r.meeting_id in (${meetings})`,
        { id: remap('id'), meeting_id: remap('meeting_id'), rule_id: remap('rule_id') });
      await cloneRows(tx, 'user_notifications', `vol v join user_notifications r on r.meeting_id in (${meetings})`,
        { id: remap('id'), meeting_id: remap('meeting_id'), occurrence_id: remap('occurrence_id') });
      await cloneRows(tx, 'crm_proposals', `vol v join crm_proposals r on r.contact_id = '${contactId}'`,
        { id: remap('id'), contact_id: 'v.id', opportunity_id: remap('opportunity_id'), replaces_proposal_id: remap('replaces_proposal_id'), proposal_number: '100000 + v.n' });
      for (const table of ['crm_proposal_items', 'crm_proposal_events']) {
        await cloneRows(tx, table, `vol v join ${table} r on r.proposal_id in (${proposals})`, { id: remap('id'), proposal_id: remap('proposal_id') });
      }
      await cloneRows(tx, 'crm_proposal_commands', `vol v join crm_proposal_commands r on r.proposal_id in (${proposals})`,
        { proposal_id: remap('proposal_id'), idempotency_key: suffix('idempotency_key') });
      await cloneRows(tx, 'crm_activities', `vol v join crm_activities r on r.contact_id = '${contactId}'`,
        { id: remap('id'), contact_id: 'v.id', opportunity_id: remap('opportunity_id'), entry_id: remap('entry_id'), proposal_id: remap('proposal_id'),
          meeting_id: remap('meeting_id'), idempotency_key: suffix('idempotency_key') });
      await tx`drop table vol`;
    }
  });
  for (const table of CRM_TABLES) await client.unsafe(`vacuum analyze public."${table}"`);
}
