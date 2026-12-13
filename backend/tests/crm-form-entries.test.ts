// backend/tests/crm-form-entries.test.ts
// Entradas de formulário para o Nero e candidatos a cliente (Spec Nero propostas, seções 5.1, 6 e 8).
import { withCallerContext, type InContext } from './rls/context-kit.js';
import 'reflect-metadata';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import * as s from '@gestaonf/database/schema';
import { CrmModule } from '../src/crm/crm.module.js';
import { FormsService } from '../src/crm/forms.service.js';
import { FormSubmissionService } from '../src/crm/form-submission.service.js';
import { LeadCaptureService } from '../src/crm/lead-capture.service.js';
import { LeadsService } from '../src/crm/leads.service.js';
import { ProposalDocumentService } from '../src/crm/proposal-document.service.js';
import { ProposalReadService } from '../src/crm/proposal-read.service.js';
import { OpportunitiesService } from '../src/crm/opportunities.service.js';
import { createFormSchema } from '../src/crm/form.schemas.js';
import { createLeadSchema } from '../src/crm/crm.schemas.js';
import { createHttpApp, createTestDatabase, seedCompany } from './helpers/crm-test-env.js';
import { asCompany } from './rls/context-kit.js';

let env: Awaited<ReturnType<typeof createTestDatabase>>;
let app: NestFastifyApplication;
let forms: InContext<FormsService>, subs: FormSubmissionService, leads: InContext<LeadsService>, capture: InContext<LeadCaptureService>;
let seed: Awaited<ReturnType<typeof seedCompany>>;
const ctx = () => ({ userId: seed.ownerId, companyId: seed.companyId });
const ids = { plan: randomUUID(), topics: randomUUID(), notes: randomUUID(), monthly: randomUUID(), yearly: randomUUID(), seo: randomUUID(), ads: randomUUID() };
const fields = [
  { id: 'name', system: true, label: 'Nome' }, { id: 'phone', system: true, label: 'Telefone' }, { id: 'email', system: true, label: 'E-mail' },
  { id: ids.plan, kind: 'SELECT', label: 'Plano', required: false, options: [{ id: ids.monthly, label: 'Mensal' }, { id: ids.yearly, label: 'Anual' }] },
  { id: ids.topics, kind: 'MULTI_SELECT', label: 'Interesses', required: false, options: [{ id: ids.seo, label: 'SEO' }, { id: ids.ads, label: 'Anúncios' }] },
  { id: ids.notes, kind: 'LONG_TEXT', label: 'Mensagem', required: false },
];
async function newForm(name: string, owner = ctx()) {
  return forms.create(owner, createFormSchema.parse({ name, fields }), randomUUID());
}
async function submit(form: { slug: string }, n: number, extra: Record<string, unknown> = {}) {
  const definition = await subs.view(form.slug);
  return subs.submit(form.slug, { formVersion: definition.version, consent: true, consentVersion: definition.consentVersion,
    answers: { name: `Pessoa ${n}`, phone: `119${String(70000000 + n)}`, email: `pessoa${n}@example.test`, ...extra } }, randomUUID(), `192.0.2.${n}`);
}
async function contactByEmail(email: string) {
  const [row] = await env.db.select().from(s.crmContacts).where(eq(s.crmContacts.email, email));
  return row;
}

beforeAll(async () => {
  vi.stubEnv('JWT_SECRET', 'crm-form-entries-isolated-secret-with-32-chars');
  env = await createTestDatabase('crm_form_entries');
  await env.migrate();
  app = await createHttpApp(env.db, CrmModule);
  forms = withCallerContext(app.get(FormsService)); subs = app.get(FormSubmissionService); leads = withCallerContext(app.get(LeadsService)); capture = withCallerContext(app.get(LeadCaptureService));
}, 60_000);
afterAll(async () => {
  try { await app?.close(); } finally { vi.unstubAllEnvs(); await env?.drop(); }
});
beforeEach(async () => { seed = await seedCompany(env.db, 'Acme'); });

describe('formEntries', () => {
  it('lista só entradas de formulário, mais recentes primeiro, sem a resposta, filtrando por formulário e sem lead arquivado', async () => {
    const site = await newForm('Contato do site'), event = await newForm('Evento');
    await submit(site, 1); await submit(event, 2); await submit(site, 3); await submit(site, 4);
    await capture.create(ctx(), createLeadSchema.parse({ lead: { name: 'Manual', email: 'manual@example.test' } }), randomUUID());
    const archived = await contactByEmail('pessoa4@example.test');
    // O lead só arquiva depois que as negociações abertas são arquivadas.
    const [deal] = await env.db.select().from(s.crmOpportunities).where(eq(s.crmOpportunities.contactId, archived.id));
    await withCallerContext(app.get(OpportunitiesService)).archive(ctx(), deal.id, deal.version);
    await leads.archive(ctx(), archived.id, archived.version);

    const all = await leads.formEntries(ctx(), { formId: null, limit: 10 });
    expect(all.total).toBe(3);
    expect(all.items.map((entry) => entry.name)).toEqual(['Pessoa 3', 'Pessoa 2', 'Pessoa 1']);
    expect(all.items[0]).toEqual({ id: expect.any(String), leadId: expect.any(String), formId: site.id, formName: 'Contato do site', receivedAt: expect.any(Date),
      name: 'Pessoa 3', phone: expect.any(String), email: 'pessoa3@example.test' });
    expect(Object.keys(all.items[0])).not.toContain('response');

    const onlyEvent = await leads.formEntries(ctx(), { formId: String(event.id), limit: 10 });
    expect(onlyEvent.items.map((entry) => entry.name)).toEqual(['Pessoa 2']);
  });

  it('não mostra entradas de outra empresa', async () => {
    const other = await seedCompany(env.db, 'Outra');
    const theirs = await newForm('Deles', { userId: other.ownerId, companyId: other.companyId });
    await submit(theirs, 5);
    expect((await leads.formEntries(ctx(), { formId: null, limit: 10 })).total).toBe(0);
    expect((await leads.formEntries(ctx(), { formId: String(theirs.id), limit: 10 })).total).toBe(0);
  });
});

describe('formEntryResponse', () => {
  it('devolve a resposta gravada na entrada, com rótulos e valores de opção', async () => {
    const form = await newForm('Orçamento');
    await submit(form, 6, { [ids.plan]: ids.yearly, [ids.topics]: [ids.seo, ids.ads], [ids.notes]: 'Quero começar em março' });
    const [entry] = (await leads.formEntries(ctx(), { formId: String(form.id), limit: 10 })).items;
    const full = await leads.formEntryResponse(ctx(), entry.id);
    expect(full).toMatchObject({ id: entry.id, formName: 'Orçamento', name: 'Pessoa 6' });
    expect(full.answers).toEqual(expect.arrayContaining([
      expect.objectContaining({ label: 'Plano', value: { optionId: ids.yearly, label: 'Anual' } }),
      expect.objectContaining({ label: 'Interesses', value: [{ optionId: ids.seo, label: 'SEO' }, { optionId: ids.ads, label: 'Anúncios' }] }),
      expect.objectContaining({ label: 'Mensagem', value: 'Quero começar em março' }),
    ]));
  });

  it('entrada de outra empresa dá "Entrada não encontrada"', async () => {
    const other = await seedCompany(env.db, 'Outra');
    const theirs = await newForm('Deles', { userId: other.ownerId, companyId: other.companyId });
    await submit(theirs, 7);
    const [entry] = (await leads.formEntries({ userId: other.ownerId, companyId: other.companyId }, { formId: null, limit: 10 })).items;
    await expect(leads.formEntryResponse(ctx(), entry.id)).rejects.toThrow('Entrada não encontrada');
  });
});

describe('customerCandidates (D7)', () => {
  it('mesmo nome, CPF/CNPJ, e-mail ou telefone, só da empresa; o prefill usa a mesma regra', async () => {
    const reads = app.get(ProposalReadService);
    const lead = await capture.create(ctx(), createLeadSchema.parse({ lead: { name: 'Diego Ramos', email: 'diego@example.test', phone: '11955550000' } }), randomUUID());
    const [byName] = await env.db.insert(s.customers).values({ companyId: seed.companyId, name: 'Diego Ramos' }).returning();
    const [byEmail] = await env.db.insert(s.customers).values({ companyId: seed.companyId, name: 'D. Ramos ME', email: 'diego@example.test' }).returning();
    await env.db.insert(s.customers).values({ companyId: seed.companyId, name: 'Outro Cliente', email: 'outro@example.test' });
    const other = await seedCompany(env.db, 'Outra');
    await env.db.insert(s.customers).values({ companyId: other.companyId, name: 'Diego Ramos' });
    const [contact] = await env.db.select().from(s.crmContacts).where(eq(s.crmContacts.id, lead.leadId));
    const found = await asCompany(seed.companyId, seed.ownerId, () => reads.customerCandidates({ companyId: seed.companyId }, contact));
    expect(found.map((row) => row.id).sort()).toEqual([byName.id, byEmail.id].sort());
    const prefill = await asCompany(seed.companyId, seed.ownerId, () => reads.prefill(ctx(), { opportunityId: lead.opportunityId }));
    const fromPrefill = 'customerCandidates' in prefill ? prefill.customerCandidates : undefined;
    expect(fromPrefill?.map((row) => row.id).sort()).toEqual([byName.id, byEmail.id].sort());
  });

  it('o CrmModule exporta os serviços de leitura de proposta e de formulário', () => {
    expect(app.get(ProposalReadService)).toBeInstanceOf(ProposalReadService);
    expect(app.get(ProposalDocumentService)).toBeInstanceOf(ProposalDocumentService);
    expect(app.get(FormsService)).toBeInstanceOf(FormsService);
  });
});
