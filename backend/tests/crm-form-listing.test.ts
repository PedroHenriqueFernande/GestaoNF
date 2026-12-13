import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { randomUUID } from 'node:crypto';
import { CrmModule } from '../src/crm/crm.module.js';
import { FormsService } from '../src/crm/forms.service.js';
import { FormSubmissionService } from '../src/crm/form-submission.service.js';
import { OpportunitiesService } from '../src/crm/opportunities.service.js';
import { LeadCaptureService } from '../src/crm/lead-capture.service.js';
import { createFormSchema } from '../src/crm/form.schemas.js';
import { createLeadSchema, listSchema } from '../src/crm/crm.schemas.js';
import { createHttpApp, createTestDatabase, recordAppQueries, seedCompany, seedMember } from './helpers/crm-test-env.js';
import { issueTokensAtCurrentVersion } from './helpers/auth-test-kit.js';
import { companyContext, withCallerContext, withContext, type InContext } from './rls/context-kit.js';

let env: Awaited<ReturnType<typeof createTestDatabase>>, app: NestFastifyApplication;
let forms: InContext<FormsService>, subs: FormSubmissionService, opps: InContext<OpportunitiesService>, capture: InContext<LeadCaptureService>;
let seed: Awaited<ReturnType<typeof seedCompany>>;
const ctx = () => ({ userId: seed.ownerId, companyId: seed.companyId });
const fixed = [{ id: 'name', system: true, label: 'Nome' }, { id: 'phone', system: true, label: 'Telefone' }, { id: 'email', system: true, label: 'E-mail' }];
const newForm = (name: string) => forms.create(ctx(), createFormSchema.parse({ name, fields: fixed }), randomUUID());
async function submit(f: { slug: string }, n: number) {
  const definition = await subs.view(f.slug);
  if (definition.status !== 'ACTIVE') throw new Error('O formulário de teste deve estar ativo');
  return subs.submit(f.slug, { formVersion: definition.version, consent: true, consentVersion: definition.consentVersion,
    answers: { name: 'P' + n, phone: '119' + String(80000000 + n), email: 'p' + n + '@x.com' } }, randomUUID(), '192.0.2.' + n);
}
beforeAll(async () => {
  vi.stubEnv('JWT_SECRET', 'crm-form-list-isolated-test-secret-with-32-characters');
  env = await createTestDatabase('crm_form_listing'); await env.migrate(); app = await createHttpApp(env.db, CrmModule);
  forms = withCallerContext(app.get(FormsService)); subs = app.get(FormSubmissionService);
  // Domínio como gestaonf_app na empresa do beforeEach (Spec RLS 00, R23).
  const scope = () => companyContext(seed.companyId, seed.ownerId);
  opps = withContext(app.get(OpportunitiesService), scope); capture = withContext(app.get(LeadCaptureService), scope);
});
afterAll(async () => {
  try { await app?.close(); } finally { vi.unstubAllEnvs(); await env?.drop(); }
});
beforeEach(async () => { seed = await seedCompany(env.db, 'Acme'); });

async function getAs(userId: string) {
  const { accessToken } = await issueTokensAtCurrentVersion(app, userId);
  const headers = { authorization: `Bearer ${accessToken}`, 'x-company-id': seed.companyId };
  return (url: string) => app.inject({ method: 'GET', url, headers });
}

describe('CRM x formulários (D13, D14)', () => {
  it('filtra por formId, inclusive excluído, e expõe formName/formDeleted sem formResponse na lista', async () => {
    const a = await newForm('Form A'), b = await newForm('Form B');
    await submit(a, 1); await submit(a, 2); await submit(b, 3);
    await capture.create(ctx(), createLeadSchema.parse({ lead: { name: 'Manual' } }), randomUUID());
    await forms.remove(ctx(), a.id, a.version);
    const list = await opps.list(ctx(), listSchema.parse({ formId: a.id }));
    expect(list.total).toBe(2);
    for (const item of list.items) {
      expect(item.origin).toMatchObject({ formId: a.id, formName: 'Form A', formDeleted: true });
      expect(item.origin).not.toHaveProperty('formResponse');
    }
    expect((await opps.overview([seed.companyId], listSchema.parse({ formId: b.id }), [])).total).toBe(1);
  });
  it('detalhe traz formResponse; manual traz formId null', async () => {
    const f = await newForm('Detalhe');
    await submit(f, 4);
    const [item] = (await opps.list(ctx(), listSchema.parse({ formId: f.id }))).items;
    const detail = await opps.get(ctx(), item.id);
    expect(detail.origin).toMatchObject({ formId: f.id, formName: 'Detalhe', formDeleted: false });
    expect(detail.origin.formResponse).toMatchObject({ formVersion: 1 });
    const m = await capture.create(ctx(), createLeadSchema.parse({ lead: { name: 'Manual' } }), randomUUID());
    expect((await opps.get(ctx(), m.opportunityId)).origin).toMatchObject({ formId: null, formName: null, formResponse: null });
  });
  it('protege as respostas com crm.access e retira o snapshot do SQL e JSON das listagens e do lead', async () => {
    const form = await newForm('Acesso separado');
    await submit(form, 5);
    const other = await seedCompany(env.db, 'Fora do escopo');
    const externalForm = await forms.create({ userId: other.ownerId, companyId: other.companyId },
      createFormSchema.parse({ name: 'Outro escopo', fields: fixed }), randomUUID());
    await submit(externalForm, 6);
    const [card] = (await opps.list(ctx(), listSchema.parse({ formId: form.id }))).items;
    const crmUser = await seedMember(env.db, seed, 'COLLABORATOR', ['crm.access']);
    const formsUser = await seedMember(env.db, seed, 'COLLABORATOR', ['forms.access', 'forms.create']);
    const crmGet = await getAs(crmUser);
    const formsGet = await getAs(formsUser);
    const detailRoute = `/crm/opportunities/${card.id}`;
    const leadRoute = `/crm/leads/${card.contactId}`;
    const filters = `formId=${form.id}`;
    const lists = [
      `/crm/opportunities?${filters}`, `/crm/overview/opportunities?companies=all&${filters}`,
      `/crm/leads?${filters}`, `/crm/overview/leads?companies=all&${filters}`,
    ];

    const recorder = recordAppQueries(env.db);
    try {
      for (const url of [...lists, leadRoute, `${leadRoute}/entries`]) {
        const result = await crmGet(url);
        expect(result.statusCode, url).toBe(200);
        expect(result.body, url).not.toContain('formResponse');
        if (lists.includes(url)) expect(result.json(), url).toMatchObject({ total: 1 });
      }
      const selectSql = recorder.queries.map(({ query }) => query).filter((query) => /^select\b/i.test(query));
      expect(selectSql.some((query) => query.includes('"crm_lead_entries"'))).toBe(true);
      expect(selectSql.every((query) => !query.includes('"form_response"'))).toBe(true);
    } finally {
      recorder.stop();
    }

    const detail = await crmGet(detailRoute);
    expect(detail.statusCode).toBe(200);
    expect(detail.json()).toMatchObject({ origin: { formResponse: { formVersion: 1, consent: { text: expect.any(String) } } } });
    expect((await crmGet(`/crm/forms/${form.id}`)).statusCode).toBe(403);
    for (const url of [detailRoute, leadRoute, `${leadRoute}/entries`, ...lists, '/crm/forms/options', '/crm/overview/forms?companies=all']) {
      expect((await formsGet(url)).statusCode, url).toBe(403);
    }
  });
});
