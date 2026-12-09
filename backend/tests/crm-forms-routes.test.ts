import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { randomUUID } from 'node:crypto';
import { CrmModule } from '../src/crm/crm.module.js';
import { CrmOverviewController } from '../src/crm/crm-overview.controller.js';
import { FormsController } from '../src/crm/forms.controller.js';
import { policyOf } from '../src/permissions/permission.decorators.js';
import { createHttpApp, createTestDatabase, seedCompany, seedMember } from './helpers/crm-test-env.js';
import { issueTokensAtCurrentVersion } from './helpers/auth-test-kit.js';

const prototype = FormsController.prototype;

describe('políticas declaradas nas rotas de formulários', () => {
  it.each([
    ['list', 'forms.access'], ['get', 'forms.access'], ['previewContext', 'forms.access'], ['suggestSlug', 'forms.create'],
    ['create', 'forms.create'], ['update', 'forms.edit'], ['remove', 'forms.delete'], ['options', 'crm.access'],
  ] as const)('%s exige %s', (handler, permission) => {
    expect(policyOf(prototype[handler])).toEqual({ kind: 'all', keys: [permission] });
  });
  it('exige crm.access nas opções consolidadas', () => {
    expect(policyOf(CrmOverviewController.prototype.listForms)).toEqual({ kind: 'all', keys: ['crm.access'] });
  });
});

const fields = [
  { id: 'name', system: true, label: 'Nome' },
  { id: 'phone', system: true, label: 'Telefone/WhatsApp' },
  { id: 'email', system: true, label: 'E-mail' },
];

describe('permissões de Formulários e CRM na API', () => {
  let env: Awaited<ReturnType<typeof createTestDatabase>>;
  let app: NestFastifyApplication;
  type AuthHeaders = { authorization: string; 'x-company-id': string };
  let formsHeaders: AuthHeaders;
  let crmHeaders: AuthHeaders;
  let editHeaders: AuthHeaders;

  beforeAll(async () => {
    env = await createTestDatabase('forms_routes');
    await env.migrate();
    const seed = await seedCompany(env.db, 'Empresa de formulários');
    const formsUser = await seedMember(env.db, seed, 'COLLABORATOR', ['forms.access', 'forms.create']);
    const crmUser = await seedMember(env.db, seed, 'COLLABORATOR', ['crm.access']);
    const editUser = await seedMember(env.db, seed, 'COLLABORATOR', ['forms.access', 'forms.edit', 'forms.delete']);
    vi.stubEnv('JWT_SECRET', 'forms-routes-isolated-test-secret-with-32-characters');
    app = await createHttpApp(env.db, CrmModule);
    async function headersFor(userId: string) {
      const { accessToken } = await issueTokensAtCurrentVersion(app, userId);
      return { authorization: `Bearer ${accessToken}`, 'x-company-id': seed.companyId };
    }
    [formsHeaders, crmHeaders, editHeaders] = await Promise.all([headersFor(formsUser), headersFor(crmUser), headersFor(editUser)]);
  });

  afterAll(async () => {
    try {
      await app?.close();
    } finally {
      vi.unstubAllEnvs();
      await env?.drop();
    }
  });

  const create = (name: string, headers: AuthHeaders) => app.inject({
    method: 'POST', url: '/crm/forms', headers: { ...headers, 'idempotency-key': randomUUID() }, payload: { name, fields },
  });

  it('permite listar e criar com Forms sem CRM e bloqueia opções e rotas de leads', async () => {
    const created = await create('Campanha sem CRM', formsHeaders);
    expect(created.statusCode).toBe(201);
    const form = created.json<{ id: string; slug: string }>();
    const list = await app.inject({ method: 'GET', url: '/crm/forms', headers: formsHeaders });
    expect(list.statusCode).toBe(200);
    expect(list.json()).toMatchObject({ items: expect.arrayContaining([expect.objectContaining({ id: form.id, slug: form.slug })]) });

    for (const url of ['/crm/forms/options', '/crm/overview/forms?companies=all', '/crm/leads', '/crm/opportunities']) {
      expect((await app.inject({ method: 'GET', url, headers: formsHeaders })).statusCode, url).toBe(403);
    }
  });

  it('permite opções simples e consolidadas com CRM sem Forms e bloqueia gestão', async () => {
    const created = await create('Campanha para o filtro', formsHeaders);
    expect(created.statusCode).toBe(201);
    const { id } = created.json<{ id: string }>();
    for (const url of ['/crm/forms/options', '/crm/overview/forms?companies=all']) {
      const response = await app.inject({ method: 'GET', url, headers: crmHeaders });
      expect(response.statusCode, url).toBe(200);
      expect(response.json()).toMatchObject({ items: expect.arrayContaining([expect.objectContaining({ id, deleted: false })]) });
    }
    expect((await app.inject({ method: 'GET', url: '/crm/forms', headers: crmHeaders })).statusCode).toBe(403);
    expect((await create('Bloqueado', crmHeaders)).statusCode).toBe(403);
  });

  it('respeita as permissões de edição e exclusão no formulário', async () => {
    const created = await create('Campanha para edição', formsHeaders);
    expect(created.statusCode).toBe(201);
    const { id, version } = created.json<{ id: string; version: number }>();
    const url = `/crm/forms/${id}`;
    const patch = { method: 'PATCH' as const, url, payload: { expectedVersion: version, status: 'INACTIVE' } };
    expect((await app.inject({ ...patch, headers: formsHeaders })).statusCode).toBe(403);
    const updated = await app.inject({ ...patch, headers: editHeaders });
    expect(updated.statusCode).toBe(200);
    const remove = { method: 'DELETE' as const, url, payload: { expectedVersion: version + 1 } };
    expect((await app.inject({ ...remove, headers: formsHeaders })).statusCode).toBe(403);
    expect((await app.inject({ ...remove, headers: editHeaders })).statusCode).toBe(204);
    expect((await app.inject({ method: 'GET', url, headers: editHeaders })).statusCode).toBe(404);
  });
});
