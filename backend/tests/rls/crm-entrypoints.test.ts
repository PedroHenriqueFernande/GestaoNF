// backend/tests/rls/crm-entrypoints.test.ts
// Spec RLS 04: pontos de entrada do CRM sob RLS. A E1 prova T-R2 (slug) e T-R3 (lembretes) com o RLS simulado nas tabelas
// (simulateCompanyRls); depois da migration de RLS a simulação é ignorada e os mesmos testes valem com as policies reais.
import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import sharp from 'sharp';
import * as s from '@gestaonf/database/schema';
import { contextualClient } from '../../src/database/contextual-client.js';
import { DatabaseService } from '../../src/database/database.module.js';
import { runWithContext } from '../../src/database/tenant-context.js';
import { R2StorageService } from '../../src/files/r2-storage.service.js';
import { resolveActor } from '../../src/permissions/permission-resolver.js';
import { CrmModule } from '../../src/crm/crm.module.js';
import { createLeadSchema } from '../../src/crm/crm.schemas.js';
import { createFormSchema } from '../../src/crm/form.schemas.js';
import { FormSubmissionService } from '../../src/crm/form-submission.service.js';
import { FormsService } from '../../src/crm/forms.service.js';
import { LeadCaptureService } from '../../src/crm/lead-capture.service.js';
import { createMeetingSchema } from '../../src/crm/meeting.schemas.js';
import { MeetingReminderService } from '../../src/crm/meeting-reminder.service.js';
import { MeetingsService } from '../../src/crm/meetings.service.js';
import { updateMeetingSettingsSchema } from '../../src/crm/meeting.schemas.js';
import { createProposalSchema } from '../../src/crm/proposal.schemas.js';
import { ProposalsService } from '../../src/crm/proposals.service.js';
import { appDatabaseOf, createHttpApp, createTestDatabase, recordAppQueries, roleClientsOf, seedCompany } from '../helpers/crm-test-env.js';
import { cancelNote, createWorld, emitAndAuthorize, fiscalServices, preserveFiscalEnv, saleCancellationService, sefinStub, salesService, COMPETENCE, type SefinRequest } from '../nfse-fixtures.js';
import { companyContext, withCallerContext, type InContext } from './context-kit.js';
import { seedCrm } from './crm-seed.js';
import { expectPgError } from './pg-error.js';
import { simulateCompanyRls } from './simulated-rls.js';

const fixed = [{ id: 'name', system: true, label: 'Nome' }, { id: 'phone', system: true, label: 'Telefone' }, { id: 'email', system: true, label: 'E-mail' }];
let env: Awaited<ReturnType<typeof createTestDatabase>>;
let app: NestFastifyApplication;
let forms: InContext<FormsService>;
let a: Awaited<ReturnType<typeof seedCompany>>, b: typeof a;
beforeAll(async () => {
  env = await createTestDatabase('rls_crm_entry'); await env.migrate();
  a = await seedCompany(env.db, 'A'); b = await seedCompany(env.db, 'B');
  app = await createHttpApp(env.db, CrmModule);
  forms = withCallerContext(app.get(FormsService));
}, 120_000);
afterAll(async () => { await app?.close(); await env?.drop(); });

describe('T-R2 (Spec 04, R1): slug global sob RLS', () => {
  it('a conferência em A vê o slug de B e sugere um livre; criar com ele dá SLUG_TAKEN', async () => {
    await forms.create({ userId: b.ownerId, companyId: b.companyId }, createFormSchema.parse({ name: 'B', slug: 'contato-x', fields: fixed }), randomUUID());
    await simulateCompanyRls(env.client, 'crm_forms', { ownerDefiner: true });
    const ctxA = { userId: a.ownerId, companyId: a.companyId };
    expect(await forms.suggestSlug(ctxA, 'contato-x')).toEqual({ slug: 'contato-x', available: false, suggestion: 'contato-x-2', reason: 'TAKEN' });
    await expect(forms.create(ctxA, createFormSchema.parse({ name: 'A', slug: 'contato-x', fields: fixed }), randomUUID()))
      .rejects.toMatchObject({ response: { code: 'SLUG_TAKEN', suggestion: 'contato-x-2' } });
  });
});

describe('T-R3 (Spec 04, R3): lembretes sob RLS', () => {
  it('a varredura acha A e B no system; cada notificação nasce na sua empresa', async () => {
    const leads = withCallerContext(app.get(LeadCaptureService)), meetings = withCallerContext(app.get(MeetingsService));
    const meetingFor = async (company: typeof a) => {
      const ctx = { userId: company.ownerId, companyId: company.companyId };
      const lead = await leads.create(ctx, createLeadSchema.parse({ lead: { name: 'Maria Souza' } }), randomUUID());
      // Reunião às 13:00Z de 15/01/2030, com lembrete 30 minutos antes (12:30Z).
      const input = createMeetingSchema.parse({ contactId: lead.leadId, opportunityId: lead.opportunityId, startsAt: '2030-01-15T10:00:00-03:00',
        endsAt: '2030-01-15T11:00:00-03:00', reminderMinutes: [30], allowConflict: false });
      return meetings.create(ctx, input, randomUUID());
    };
    const meetingA = await meetingFor(a);
    await meetingFor(b);
    // Ocorrência de A que já foi cancelada: tem de continuar CANCELED.
    const [pending] = await env.db.select().from(s.crmMeetingReminderOccurrences).where(eq(s.crmMeetingReminderOccurrences.meetingId, String(meetingA.meetingId)));
    const [canceled] = await env.db.insert(s.crmMeetingReminderOccurrences).values({
      companyId: a.companyId, meetingId: pending.meetingId, ruleId: pending.ruleId, recipientUserId: pending.recipientUserId,
      scheduleRevision: 99, remindAt: new Date('2030-01-15T12:00:00.000Z'), status: 'CANCELED',
    }).returning();
    for (const table of ['crm_meetings', 'crm_meeting_reminder_rules', 'crm_meeting_reminder_occurrences', 'user_notifications']) {
      await simulateCompanyRls(env.client, table);
    }
    const stats = await app.get(MeetingReminderService).dispatchDue(new Date('2030-01-15T12:31:00.000Z'));
    expect(stats).toMatchObject({ delivered: 2 });
    const rows = await env.db.select({ companyId: s.userNotifications.companyId, recipient: s.userNotifications.recipientUserId }).from(s.userNotifications);
    // Empresa e destinatário certos: o dono de cada empresa recebe a notificação da própria reunião.
    const pair = (r: { companyId: string; recipient: string }) => `${r.companyId}:${r.recipient}`;
    expect(rows.map(pair).sort()).toEqual([pair({ companyId: a.companyId, recipient: a.ownerId }), pair({ companyId: b.companyId, recipient: b.ownerId })].sort());
    const [stillCanceled] = await env.db.select().from(s.crmMeetingReminderOccurrences).where(eq(s.crmMeetingReminderOccurrences.id, canceled.id));
    expect(stillCanceled.status).toBe('CANCELED');
  });
});

describe('T-R12 (Spec 04, R1b): envio público pelo DEFINER', () => {
  it('replay de envio aceito depois da exclusão dá 200 (created: false); chave nova dá 404 FORM_NOT_FOUND; B não ganha linha', async () => {
    await simulateCompanyRls(env.client, 'crm_forms', { ownerDefiner: true });
    const ctxA = { userId: a.ownerId, companyId: a.companyId };
    const form = await forms.create(ctxA, createFormSchema.parse({ name: 'Campanha', slug: 'envio-replay', fields: fixed }), randomUUID());
    const subs = app.get(FormSubmissionService);
    const view = await subs.view(form.slug);
    if (view.status !== 'ACTIVE') throw new Error('O formulário de teste deve estar ativo');
    const payload = { formVersion: form.version, consent: true, consentVersion: view.consentVersion,
      answers: { name: 'Lia', phone: '(11) 98888-1111', email: 'lia@x.com' } };
    const count = async (companyId: string) => (await env.db.select().from(s.crmLeadEntries).where(eq(s.crmLeadEntries.companyId, companyId))).length;
    const beforeA = await count(a.companyId), beforeB = await count(b.companyId);
    const key = randomUUID();
    expect(await subs.submit(form.slug, payload, key, '198.51.100.71')).toMatchObject({ created: true });
    expect(await count(a.companyId)).toBe(beforeA + 1);
    await forms.remove(ctxA, form.id, form.version);
    expect(await subs.submit(form.slug, payload, key, '198.51.100.72')).toEqual({ created: false });
    await expect(subs.submit(form.slug, payload, randomUUID(), '198.51.100.73')).rejects.toMatchObject({ status: 404 });
    await expect(subs.submit(form.slug, payload, randomUUID(), '198.51.100.74')).rejects.toMatchObject({ response: { code: 'FORM_NOT_FOUND' } });
    expect(await count(a.companyId)).toBe(beforeA + 1);
    expect(await count(b.companyId)).toBe(beforeB);
  });
});

/** Spec 04, R11: tabelas que o fluxo público pode tocar. Incluir outra exige motivo na Spec. */
const PUBLIC_FORM_TABLES = new Set(['crm_forms', 'crm_contacts', 'crm_lead_entries', 'crm_opportunities', 'crm_pipelines', 'crm_pipeline_stages',
  'crm_activities', 'crm_settings', 'company_logo_files', 'companies', 'company_users', 'services', 'public_request_limits',
  // companyOperational (account-policy.ts:23-27): disponibilidade da empresa, só leitura (R11; pendência da Spec 10 em company_plans).
  'accounts', 'company_plans']);
/** Resolvedores DEFINER permitidos no fluxo público (R1b e R25 da 01): aparecem como `from` nas consultas gravadas. */
const PUBLIC_FORM_DEFINERS = new Set(['app_resolve_public_form', 'app_resolve_submission_form']);

describe('Pontos de entrada com o seed completo (A, A2 e B)', () => {
  let full: Awaited<ReturnType<typeof createTestDatabase>>;
  let seed: Awaited<ReturnType<typeof seedCrm>>;
  let recorder: ReturnType<typeof recordAppQueries>;
  let restoreEnv: () => void;
  beforeAll(async () => {
    full = await createTestDatabase('rls_crm_entry_full'); await full.migrate();
    seed = await seedCrm(full);
    recorder = recordAppQueries(full.db);
  }, 180_000);
  afterAll(async () => { recorder?.stop(); await seed?.close?.(); await full?.drop(); vi.unstubAllEnvs(); });
  beforeEach(() => { restoreEnv = preserveFiscalEnv(); });
  afterEach(() => { restoreEnv(); });

  const ctxA = () => ({ userId: seed.owner, companyId: seed.a });
  const get = (url: string, token = seed.token, company: string | null = seed.a) =>
    seed.app.inject({ method: 'GET', url, headers: { authorization: `Bearer ${token}`, ...(company ? { 'x-company-id': company } : {}) } });
  const post = (url: string, payload: unknown, company = seed.a) =>
    seed.app.inject({ method: 'POST', url, payload: JSON.stringify(payload), headers: { authorization: `Bearer ${seed.token}`, 'x-company-id': company, 'content-type': 'application/json', 'idempotency-key': randomUUID() } });
  const leadsCount = async (companyId: string) => (await full.db.select().from(s.crmLeadEntries).where(eq(s.crmLeadEntries.companyId, companyId))).length;
  const day = (offset: number) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
  const PERIOD = `from=${day(-364)}&to=${day(0)}`;

  describe('T-R1 (Spec 04, R11): fluxo público só toca as tabelas esperadas', () => {
    it('visualização, logo e envio usam os DEFINER e as tabelas da lista; A ganha a captação e B nada', async () => {
      const image = await sharp({ create: { width: 128, height: 128, channels: 3, background: '#f09455' } }).webp().toBuffer();
      vi.spyOn(seed.app.get(R2StorageService), 'readFinalObject').mockResolvedValue(image);
      const beforeA = await leadsCount(seed.a), beforeB = await leadsCount(seed.b);
      recorder.queries.length = 0;
      const view = await seed.app.inject({ method: 'GET', url: `/public/forms/${seed.formA.slug}` });
      expect(view.statusCode).toBe(200);
      // companyOperational enxerga accounts e company_plans no contexto public; um falso aqui seria silencioso (409 FORM_UNAVAILABLE).
      expect(view.json<{ status: string }>().status).toBe('ACTIVE');
      const logo = await seed.app.inject({ method: 'GET', url: `/public/forms/${seed.formA.slug}/logo` });
      expect(logo.statusCode).toBe(200);
      const submission = await seed.app.inject({ method: 'POST', url: `/public/forms/${seed.formA.slug}/submissions`, payload: JSON.stringify({
        formVersion: view.json<{ version: number }>().version, consent: true, consentVersion: view.json<{ consentVersion: string }>().consentVersion,
        answers: { name: 'Visitante Novo', phone: '11977776666', email: `visitante-${randomUUID()}@example.test` } }),
      headers: { 'content-type': 'application/json', 'idempotency-key': randomUUID(), 'x-forwarded-for': '203.0.113.91' } });
      expect(submission.statusCode, submission.body).toBeLessThan(300);
      const touched = new Set<string>();
      for (const { query } of recorder.queries) for (const match of query.matchAll(/\b(?:from|join|into|update(?!\s+set\b))\s+"?(?:public"?\.)?"?(\w+)"?/gi)) touched.add(match[1].toLowerCase());
      const outside = [...touched].filter((name) => !PUBLIC_FORM_TABLES.has(name) && !PUBLIC_FORM_DEFINERS.has(name));
      expect(outside, 'tabelas ou objetos fora da lista do fluxo público').toEqual([]);
      for (const definer of PUBLIC_FORM_DEFINERS) expect(touched, definer).toContain(definer);
      expect(await leadsCount(seed.a)).toBe(beforeA + 1);
      expect(await leadsCount(seed.b)).toBe(beforeB);
    });
  });

  describe('T-R4 (Spec 04, R6): triggers e contador de propostas', () => {
    const proposals = () => withCallerContext(seed.app.get(ProposalsService));
    const items = [{ serviceId: '', quantity: '1.0000', unitPrice: '1000.00' }, { serviceId: '', quantity: '2.0000', unitPrice: '500.00' }];
    const serviceOf = async (company: string) => (await full.db.select().from(s.services).where(eq(s.services.companyId, company)))[0].id;
    const create = async (company: string, owner: string, opportunityId: string) => {
      const serviceId = await serviceOf(company);
      return proposals().create({ userId: owner, companyId: company }, createProposalSchema.parse({ opportunityId, items: items.map((item) => ({ ...item, serviceId })) }), randomUUID());
    };
    it('criar com 2 itens emite no COMMIT, duas criações em paralelo numeram em sequência e B começa a própria numeração', async () => {
      const first = await create(seed.a, seed.owner, seed.flowA.opportunityId);
      expect(first).toMatchObject({ status: 'SENT', totalAmount: '2000.00' });
      const [maxA] = await full.client`select max(proposal_number)::int as n from crm_proposals where company_id = ${seed.a}`;
      const [maxB] = await full.client`select max(proposal_number)::int as n from crm_proposals where company_id = ${seed.b}`;
      const pair = await Promise.all([create(seed.a, seed.owner, seed.flowA.opportunityId), create(seed.a, seed.owner, seed.flowA.opportunityId)]);
      const numbers = pair.map((p) => Number(p.proposalNumber)).sort((x, y) => x - y);
      expect(numbers[1]).toBe(numbers[0] + 1);
      expect(numbers[0]).toBe(maxA.n + 1);
      const inB = await create(seed.b, seed.ownerB, seed.flowB.opportunityId);
      expect(Number(inB.proposalNumber)).toBe(maxB.n + 1);
      expect(Number(inB.proposalNumber)).not.toBe(numbers[1] + 1);
    });
    it('alterar o cabeçalho de uma proposta enviada mantém o erro 23514', async () => {
      const app = contextualClient(roleClientsOf(full.db).appClient);
      await runWithContext(companyContext(seed.a, seed.owner), () => expectPgError(
        app.unsafe("update public.crm_proposals set recipient_name = 'Outro' where id = $1", [seed.proposalA]), '23514'));
    });
  });

  describe('T-R5 (Spec 04, R6): ON CONFLICT sob RLS, sem 42501', () => {
    it('configurações da agenda duas vezes, setRules repetido e notificação repetida da mesma ocorrência', async () => {
      const meetings = withCallerContext(seed.app.get(MeetingsService));
      const first = await meetings.getSettings(ctxA());
      const changed = await meetings.updateSettings(ctxA(), updateMeetingSettingsSchema.parse({ expectedVersion: first.version, defaultReminderMinutes: 45 }));
      const again = await meetings.updateSettings(ctxA(), updateMeetingSettingsSchema.parse({ expectedVersion: changed.version, conflictPolicy: 'ALLOW' }));
      expect(again.version).toBe(changed.version + 1);

      const reminders = seed.app.get(MeetingReminderService), database = seed.app.get(DatabaseService);
      const [meeting] = await full.db.select().from(s.crmMeetings).where(eq(s.crmMeetings.id, seed.meetingA));
      const apply = () => runWithContext(companyContext(seed.a, seed.owner), () => database.db.transaction((tx) => reminders.setRules(tx, meeting, [30, 60])));
      await apply(); await apply();
      const active = await full.db.select().from(s.crmMeetingReminders).where(eq(s.crmMeetingReminders.meetingId, seed.meetingA));
      expect(active.filter((rule) => rule.active).map((rule) => rule.minutesBefore).sort()).toEqual([30, 60]);

      const [notification] = await full.db.select().from(s.userNotifications).where(eq(s.userNotifications.meetingId, seed.meetingA));
      const repeat = () => runWithContext({ kind: 'job', userId: null, companyIds: [seed.a] }, () => database.db.insert(s.userNotifications).values({
        companyId: seed.a, recipientUserId: notification.recipientUserId, meetingId: notification.meetingId, occurrenceId: notification.occurrenceId,
        title: 'Reunião agendada', body: 'Repetida' }).onConflictDoNothing({ target: s.userNotifications.occurrenceId }));
      await repeat();
      expect(await full.db.select().from(s.userNotifications).where(eq(s.userNotifications.occurrenceId, notification.occurrenceId))).toHaveLength(1);
    });
  });

  describe('T-R6 (Spec 04, R6): notificações por usuário', () => {
    it('A não conta as de B; o colaborador não vê nem lê a do dono', async () => {
      const app = contextualClient(roleClientsOf(full.db).appClient);
      const [other] = await runWithContext(companyContext(seed.a, seed.owner), () => app.unsafe('select count(*)::int as n from user_notifications where company_id = $1', [seed.b]));
      expect(other.n).toBe(0);
      const reminders = withCallerContext(seed.app.get(MeetingReminderService));
      const member = { userId: seed.member, companyId: seed.a };
      expect((await reminders.notifications(member, { limit: 50, offset: 0, unreadOnly: false })).items).toEqual([]);
      const [ownersNotification] = await full.db.select().from(s.userNotifications).where(eq(s.userNotifications.meetingId, seed.meetingA));
      expect((await reminders.notifications(ctxA(), { limit: 50, offset: 0, unreadOnly: false })).items.map((item) => item.id)).toContain(ownersNotification.id);
      await expect(reminders.read(member, ownersNotification.id)).rejects.toMatchObject({ status: 404, message: 'Notificação não encontrada' });
    });
  });

  describe('T-R7 (Spec 04, R13): automações entre proposta, venda e negociação', () => {
    const stateOf = async (proposalId: string, opportunityId: string) => ({
      proposal: (await full.db.select().from(s.crmProposals).where(eq(s.crmProposals.id, proposalId)))[0].status,
      opportunity: (await full.db.select().from(s.crmOpportunities).where(eq(s.crmOpportunities.id, opportunityId)))[0].commercialStatus,
    });
    const readyDraft = async (companyId: string, saleId: string) => {
      const [sale] = await full.db.update(s.sales).set({ soldOn: COMPETENCE }).where(eq(s.sales.id, saleId)).returning();
      await full.db.insert(s.saleInstallments).values({ companyId, saleId, number: 1, paymentMethod: 'PIX', amount: sale.totalAmount, dueOn: '2027-12-05' });
    };
    const versionOf = async (saleId: string) => (await full.db.select({ version: s.sales.version }).from(s.sales).where(eq(s.sales.id, saleId)))[0].version;

    it('confirmar e cancelar o pedido de uma proposta, pela rota, atualiza a proposta e a negociação de A', async () => {
      const leads = withCallerContext(seed.app.get(LeadCaptureService)), proposals = withCallerContext(seed.app.get(ProposalsService));
      const [service] = await full.db.select().from(s.services).where(eq(s.services.companyId, seed.a));
      const lead = await leads.create(ctxA(), createLeadSchema.parse({ lead: { name: 'Comprador A' }, interest: { primaryServiceId: service.id } }), randomUUID());
      const created = await proposals.create(ctxA(), createProposalSchema.parse({ opportunityId: lead.opportunityId, newCustomer: {}, items: [{ serviceId: service.id, quantity: '1.0000', unitPrice: '1000.00' }] }), randomUUID());
      const proposalId = String(created.proposalId);
      const [issued] = await full.db.select({ version: s.crmProposals.version }).from(s.crmProposals).where(eq(s.crmProposals.id, proposalId));
      await proposals.transition(ctxA(), proposalId, 'accept', { expectedVersion: issued.version }, randomUUID());
      const actor = await resolveActor(appDatabaseOf(full.db).db, seed.owner, seed.a);
      if (!actor) throw new Error('Titular de A sem acesso');
      const [accepted] = await full.db.select({ version: s.crmProposals.version }).from(s.crmProposals).where(eq(s.crmProposals.id, proposalId));
      const converted = await proposals.convert(ctxA(), proposalId, { expectedVersion: accepted.version }, randomUUID(), actor);
      const saleId = String(converted.saleId);
      await readyDraft(seed.a, saleId);
      const confirm = await post(`/sales/${saleId}/confirm`, { expectedVersion: await versionOf(saleId), initialReceipts: [] });
      expect(confirm.statusCode, confirm.body).toBeLessThan(300);
      expect(await stateOf(proposalId, lead.opportunityId)).toEqual({ proposal: 'CONVERTED', opportunity: 'WON' });
      const cancel = await post(`/sales/${saleId}/cancel`, { expectedVersion: await versionOf(saleId), reason: 'Cliente desistiu' });
      expect(cancel.statusCode, cancel.body).toBeLessThan(300);
      expect(await stateOf(proposalId, lead.opportunityId)).toEqual({ proposal: 'ACCEPTED', opportunity: 'QUALIFIED' });
    });

    it('cancelamento fiscal no contexto job de A com o evento de outra empresa não altera a proposta nem a negociação dela', async () => {
      const world = await createWorld(full.db);
      await full.db.insert(s.companySettings).values({ companyId: world.company, cancelSaleOnNfseCancel: true }).onConflictDoUpdate({ target: s.companySettings.companyId, set: { cancelSaleOnNfseCancel: true } });
      const world_ctx = { userId: world.owner, companyId: world.company };
      const proposals = withCallerContext(seed.app.get(ProposalsService));
      const created = await proposals.create(world_ctx, createProposalSchema.parse({ customerId: world.customer.id, createOpportunity: true,
        items: [{ serviceId: world.service.id, quantity: '1.0000', unitPrice: '100.00' }] }), randomUUID());
      const proposalId = String(created.proposalId);
      const [opportunityRow] = await full.db.select().from(s.crmProposals).where(eq(s.crmProposals.id, proposalId));
      const opportunityId = opportunityRow.opportunityId;
      const [issued] = await full.db.select({ version: s.crmProposals.version }).from(s.crmProposals).where(eq(s.crmProposals.id, proposalId));
      await proposals.transition(world_ctx, proposalId, 'accept', { expectedVersion: issued.version }, randomUUID());
      const [accepted] = await full.db.select({ version: s.crmProposals.version }).from(s.crmProposals).where(eq(s.crmProposals.id, proposalId));
      const converted = await proposals.convert(world_ctx, proposalId, { expectedVersion: accepted.version }, randomUUID(), world.actor);
      const saleId = String(converted.saleId);
      await readyDraft(world.company, saleId);
      await salesService(full.db).confirm(world.actor, saleId, { expectedVersion: await versionOf(saleId), initialReceipts: [] }, 'test:crm-confirm');
      const calls: SefinRequest[] = [];
      const services = fiscalServices(full.db, world, sefinStub(calls));
      const { document } = await emitAndAuthorize(services, world, saleId);
      const event = await cancelNote(services, world, document!.id, true);
      const service = saleCancellationService(full.db);
      const saleStatus = async () => (await full.db.select().from(s.sales).where(eq(s.sales.id, saleId)))[0].status;
      const before = await stateOf(proposalId, opportunityId);
      expect(before.opportunity).toBe('WON');

      // Spec RLS 05 (R14, esclarecimento): o evento de B é invisível no job de A; apply cai em nfse_sale_auto_cancel_ignored e não toca B (antes, o erro vinha do RLS de sales).
      await expect(runWithContext({ kind: 'job', userId: null, companyIds: [seed.a] }, () => service.apply(world.company, event.id))).resolves.toBe('DONE');
      expect(await saleStatus()).toBe('CONFIRMED');
      expect(await stateOf(proposalId, opportunityId)).toEqual(before);

      await runWithContext({ kind: 'job', userId: null, companyIds: [world.company] }, () => service.apply(world.company, event.id));
      expect(await saleStatus()).toBe('CANCELED');
      expect((await stateOf(proposalId, opportunityId)).opportunity).toBe('QUALIFIED');
    });
  });

  describe('T-R11 (Spec 04, R14): relatórios do CRM', () => {
    it('leads e reuniões de A, em JSON e PDF, não trazem dados de B', async () => {
      const leads = await get(`/reports/lead-entries?${PERIOD}`);
      expect(leads.statusCode, leads.body).toBe(200);
      expect(leads.payload).toContain('Contato Empresa A-MARCA');
      expect(leads.payload).not.toContain('B-MARCA');
      const pdf = await get(`/reports/lead-entries/pdf?${PERIOD}`);
      expect(pdf.statusCode, pdf.body).toBe(200);
      expect(pdf.headers['content-type']).toContain('application/pdf');
      const meetings = await get('/reports/meetings?from=2030-01-01&to=2030-12-31');
      expect(meetings.statusCode, meetings.body).toBe(200);
      expect(meetings.payload).toContain('Contato Empresa A-MARCA');
      expect(meetings.payload).not.toContain('B-MARCA');
    });
    it('consolidado de A e A2 traz as duas marcas e nenhuma de B', async () => {
      const overview = await get(`/reports/overview/lead-entries?companyIds=${seed.a},${seed.a2}&${PERIOD}`, seed.token, null);
      expect(overview.statusCode, overview.body).toBe(200);
      expect(overview.payload).toContain('Empresa A-MARCA');
      expect(overview.payload).toContain('A2-MARCA');
      expect(overview.payload).not.toContain('B-MARCA');
    });
  });
});
