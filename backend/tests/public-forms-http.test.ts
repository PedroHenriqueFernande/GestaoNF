import { withCallerContext, type InContext } from './rls/context-kit.js';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { createHash, randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import * as s from '@gestaonf/database/schema';
import sharp from 'sharp';
import { CrmModule } from '../src/crm/crm.module.js';
import { commandHash } from '../src/crm/crm-normalization.js';
import { FormsService } from '../src/crm/forms.service.js';
import { createFormSchema } from '../src/crm/form.schemas.js';
import { PublicRequestExceptionFilter } from '../src/common/public-request-exception.filter.js';
import { PUBLIC_BODY_LIMIT, registerPublicRequestHandling, registerPublicRouteLimits } from '../src/common/public-routes.js';
import { updateFormSchema } from '../src/crm/form.schemas.js';
import { R2StorageService } from '../src/files/r2-storage.service.js';
import { createHttpApp, createTestDatabase, seedCompany } from './helpers/crm-test-env.js';

let env: Awaited<ReturnType<typeof createTestDatabase>>, app: NestFastifyApplication, forms: InContext<FormsService>;
let seed: Awaited<ReturnType<typeof seedCompany>>, form: Awaited<ReturnType<FormsService['create']>>;
let consentVersion: string;
const fixed = [{ id: 'name', system: true, label: 'Nome' }, { id: 'phone', system: true, label: 'Telefone' }, { id: 'email', system: true, label: 'E-mail' }];
const payload = (over: object = {}) => ({ formVersion: form.version, consent: true, consentVersion,
  answers: { name: 'Lia', phone: '11988881111', email: 'lia@x.com' }, ...over });
const post = (ip: string, body: object = payload(), key = randomUUID()) => app.inject({ method: 'POST', url: '/public/forms/' + form.slug + '/submissions',
  headers: { 'content-type': 'application/json', 'idempotency-key': key, 'x-forwarded-for': ip }, payload: JSON.stringify(body) });

beforeAll(async () => {
  vi.stubEnv('JWT_SECRET', 'public-forms-isolated-test-secret-with-32-chars');
  env = await createTestDatabase('public_forms_http'); await env.migrate();
  app = await createHttpApp(env.db, CrmModule, (a) => {
    const adapter = a.getHttpAdapter();
    registerPublicRouteLimits(adapter.getInstance());
    registerPublicRequestHandling(adapter.getInstance());
    a.useGlobalFilters(new PublicRequestExceptionFilter(adapter));
  });
  forms = withCallerContext(app.get(FormsService));
});
afterAll(async () => { await app?.close(); await env?.drop(); vi.unstubAllEnvs(); });
afterEach(() => { vi.restoreAllMocks(); });
beforeEach(async () => {
  seed = await seedCompany(env.db, 'Acme');
  form = await forms.create({ userId: seed.ownerId, companyId: seed.companyId }, createFormSchema.parse({ name: 'Interna', fields: fixed }), randomUUID());
  const view = await app.inject({ method: 'GET', url: `/public/forms/${form.slug}` });
  expect(view.statusCode).toBe(200);
  consentVersion = view.json<{ consentVersion: string }>().consentVersion;
});

describe('rotas públicas (Spec §6.2, §9)', () => {
  it('GET sem login, com no-store e sem nome interno', async () => {
    const r = await app.inject({ method: 'GET', url: '/public/forms/' + form.slug });
    expect(r.statusCode).toBe(200);
    expect(r.headers['cache-control']).toBe('no-store');
    expect(r.body).not.toContain('Interna');
  });
  it('POST 201 e repetição 200, sempre { status: RECEIVED } sem IDs', async () => {
    const key = randomUUID();
    const a = await post('203.0.113.1', payload(), key), b = await post('203.0.113.1', payload(), key);
    expect([a.statusCode, b.statusCode]).toEqual([201, 200]);
    expect(a.json()).toEqual({ status: 'RECEIVED' });
    expect(b.json()).toEqual({ status: 'RECEIVED' });
  });
  it('valida os termos exibidos mesmo quando só o nome fantasia muda', async () => {
    const ctx = { userId: seed.ownerId, companyId: seed.companyId };
    form = await forms.update(ctx, form.id, updateFormSchema.parse({ expectedVersion: form.version, privacyPolicyUrl: 'https://example.test/privacidade' }));
    const url = `/public/forms/${form.slug}`;
    const original = (await app.inject({ method: 'GET', url })).json();
    expect(original.consentVersion).toBe(commandHash({ text: original.consentText, privacyPolicyUrl: original.privacyPolicyUrl }));
    const key = randomUUID();
    const ip = '203.0.113.11';
    const accepted = payload({ consentVersion: original.consentVersion });
    expect((await post(ip, accepted, key)).statusCode).toBe(201);

    await env.db.update(s.companies).set({ tradeName: 'Novo nome' }).where(eq(s.companies.id, seed.companyId));
    const stale = await post(ip, accepted);
    expect(stale.statusCode).toBe(409);
    expect(stale.json()).toMatchObject({ code: 'FORM_CHANGED' });
    expect((await env.db.select().from(s.crmLeadEntries).where(eq(s.crmLeadEntries.formId, form.id)))).toHaveLength(1);

    const refreshed = (await app.inject({ method: 'GET', url })).json();
    expect(refreshed.version).toBe(original.version);
    expect(refreshed.consentText).toContain('Novo nome');
    expect(refreshed.consentVersion).not.toBe(original.consentVersion);
    const updated = payload({ consentVersion: refreshed.consentVersion });
    const replay = await post(ip, accepted, key);
    expect(replay.statusCode).toBe(200);
    expect(replay.json()).toEqual({ status: 'RECEIVED' });
    const conflict = await post(ip, updated, key);
    expect(conflict.statusCode).toBe(409);
    expect(conflict.json()).toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    expect((await post(ip, updated)).statusCode).toBe(201);
    const entries = await env.db.select().from(s.crmLeadEntries).where(eq(s.crmLeadEntries.formId, form.id));
    expect(entries).toHaveLength(2);
    for (const shown of [original, refreshed]) {
      expect(entries).toContainEqual(expect.objectContaining({
        formResponse: expect.objectContaining({
          consent: { text: shown.consentText, privacyPolicyUrl: shown.privacyPolicyUrl, acceptedAt: expect.any(String) },
        }),
      }));
    }

    await forms.remove(ctx, form.id, form.version);
    expect((await post(ip, accepted, key)).statusCode).toBe(200);
  });
  it('só aceita envio sem token quando coincide com o hash de uma entrada legada', async () => {
    const ip = '203.0.113.12';
    const key = randomUUID();
    const { consentVersion: _token, ...legacy } = payload();
    const missing = await post(ip, legacy);
    expect(missing.statusCode).toBe(409);
    expect(missing.json()).toMatchObject({ code: 'FORM_CHANGED' });
    const malformed = await post(ip, payload({ consentVersion: 'd'.repeat(63) + 'z' }));
    expect(malformed.statusCode).toBe(400);
    expect(malformed.json()).toMatchObject({ code: 'VALIDATION', errors: [{ path: 'consentVersion' }] });
    expect(await env.db.select().from(s.crmLeadEntries).where(eq(s.crmLeadEntries.formId, form.id))).toHaveLength(0);

    expect((await post(ip, payload(), key)).statusCode).toBe(201);
    const [entry] = await env.db.select().from(s.crmLeadEntries).where(eq(s.crmLeadEntries.formId, form.id));
    const legacyHash = commandHash({
      formId: form.id, ...legacy, utm: { source: null, medium: null, campaign: null, content: null, term: null },
    });
    expect(entry.requestHash).not.toBe(legacyHash);
    await env.db.update(s.crmLeadEntries).set({ requestHash: legacyHash }).where(eq(s.crmLeadEntries.id, entry.id));
    await env.db.update(s.companies).set({ tradeName: 'Novo nome' }).where(eq(s.companies.id, seed.companyId));
    await forms.remove({ userId: seed.ownerId, companyId: seed.companyId }, form.id, form.version);
    const replay = await post(ip, legacy, key);
    expect(replay.statusCode).toBe(200);
    expect(replay.json()).toEqual({ status: 'RECEIVED' });
    expect((await post(ip, payload(), key)).json()).toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    expect(await env.db.select().from(s.crmLeadEntries).where(eq(s.crmLeadEntries.formId, form.id))).toHaveLength(1);
  });
  it('honeypot: 200 sem gravar', async () => {
    expect((await post('203.0.113.2', payload({ website: 'x' }))).statusCode).toBe(200);
    expect(await env.db.select().from(s.crmLeadEntries).where(eq(s.crmLeadEntries.formId, form.id))).toHaveLength(0);
  });
  it('11º envio do mesmo IP no mesmo formulário: 429 RATE_LIMITED', async () => {
    for (let i = 0; i < 10; i++) expect((await post('203.0.113.3')).statusCode).toBe(201);
    const r = await post('203.0.113.3');
    expect(r.statusCode).toBe(429);
    expect(r.json()).toMatchObject({ code: 'RATE_LIMITED' });
  });
  it('limite por formulário (500/h) e global por IP (30/15 min)', async () => {
    const formKey = createHash('sha256').update('form-submit:form:' + form.id).digest('hex');
    await env.db.insert(s.publicRequestLimits).values({ key: formKey, startedAt: new Date(), count: 500 });
    expect((await post('203.0.113.4')).statusCode).toBe(429);
    const ipKey = createHash('sha256').update('form-submit:ip:203.0.113.5').digest('hex');
    await env.db.insert(s.publicRequestLimits).values({ key: ipKey, startedAt: new Date(), count: 30 });
    expect((await post('203.0.113.5')).statusCode).toBe(429);
  });
  it('corpo acima de 64 KB: 413', async () => {
    expect((await post('203.0.113.6', payload({ answers: { name: 'x'.repeat(PUBLIC_BODY_LIMIT) } }))).statusCode).toBe(413);
  });
  it('Idempotency-Key ausente ou inválida: 400', async () => {
    const r = await app.inject({ method: 'POST', url: '/public/forms/' + form.slug + '/submissions', headers: { 'content-type': 'application/json' }, payload: JSON.stringify(payload()) });
    expect(r.statusCode).toBe(400);
  });
  it('erro de validação devolve code VALIDATION e errors por campo', async () => {
    const r = await post('203.0.113.7', payload({ answers: { name: 'Lia', phone: '98888', email: 'lia@x.com' } }));
    expect(r.statusCode).toBe(400);
    expect(r.json()).toMatchObject({ code: 'VALIDATION', errors: [{ path: 'answers.phone', message: 'Informe o telefone com DDD.' }] });
  });
  it('contabiliza tentativas com respostas inválidas e honeypot nos limites', async () => {
    const ip = '203.0.113.8';
    const invalid = payload({ answers: { name: 'Lia', phone: '98888', email: 'lia@x.com' } });
    for (let attempt = 0; attempt < 5; attempt++) {
      expect((await post(ip, invalid)).statusCode).toBe(400);
      expect((await post(ip, payload({ website: 'isca' }))).statusCode).toBe(200);
    }
    expect((await post(ip)).statusCode).toBe(429);
    expect(await env.db.select().from(s.crmLeadEntries).where(eq(s.crmLeadEntries.formId, form.id))).toHaveLength(0);
  });
});

async function attachLogo() {
  const id = randomUUID();
  const prefix = `company-logos/${seed.companyId}/${id}`;
  const key = `${prefix}/logo-128.webp`;
  const bucket = 'bucket-sintetico-privado';
  const image = await sharp({ create: { width: 128, height: 128, channels: 3, background: '#f09455' } }).webp().toBuffer();
  await env.db.insert(s.companyLogoFiles).values({
    id, companyId: seed.companyId, createdByUserId: seed.ownerId, requestKey: randomUUID(),
    requestHash: 'a'.repeat(64), inputMimeType: 'image/webp', expectedBytes: image.length,
    mimeType: 'image/webp', sizeBytes: image.length, width: 128, height: 128,
    sha256: createHash('sha256').update(image).digest('hex'), thumbSizeBytes: image.length, thumbWidth: 128, thumbHeight: 128,
    bucket, stagingKey: `uploads/${prefix}`, objectKey: `${prefix}/logo.webp`, thumbObjectKey: key,
    status: 'ACTIVE', uploadExpiresAt: new Date(), readyAt: new Date(),
  });
  await env.db.update(s.companies).set({ logoId: id }).where(eq(s.companies.id, seed.companyId));
  return { id, key, bucket, image };
}

describe('logo na página pública', () => {
  it('expõe apenas caminho pelo slug e serve bytes WebP no formulário ativo ou inativo', async () => {
    const { id, key, bucket, image } = await attachLogo();
    const storage = app.get(R2StorageService);
    const read = vi.spyOn(storage, 'readFinalObject').mockResolvedValue(image);
    const sign = vi.spyOn(storage, 'signDownload');
    const formUrl = `/public/forms/${form.slug}`;
    const logoUrl = `${formUrl}/logo`;
    const view = await app.inject({ method: 'GET', url: formUrl });
    expect(view.statusCode).toBe(200);
    expect(view.json()).toEqual({
      status: 'ACTIVE', version: 1, title: 'Acme', description: null, privacyPolicyUrl: null,
      company: { tradeName: 'Acme', logoUrl },
      fields: fixed.map((field) => ({ ...field, required: true })),
      consentText: 'Concordo que a Acme use meus dados para entrar em contato sobre este pedido.',
      consentVersion,
      thankYouMessage: 'Recebemos seus dados! Em breve a Acme entrará em contato.',
    });
    for (const internal of [id, seed.companyId, seed.ownerId, form.id, key, bucket, 'X-Amz-', 'https://']) {
      expect(view.body).not.toContain(internal);
    }
    expect(read).not.toHaveBeenCalled();

    const logo = await app.inject({ method: 'GET', url: logoUrl });
    expect(logo.statusCode).toBe(200);
    expect(logo.headers).toMatchObject({ 'content-type': 'image/webp', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
    expect(logo.headers.location).toBeUndefined();
    expect(logo.rawPayload).toEqual(image);
    expect(read).toHaveBeenCalledExactlyOnceWith(bucket, key, image.length, 'image/webp', 2000);
    expect(sign).not.toHaveBeenCalled();

    const updated = await forms.update({ userId: seed.ownerId, companyId: seed.companyId }, form.id,
      updateFormSchema.parse({ expectedVersion: 1, status: 'INACTIVE' }));
    const inactive = await app.inject({ method: 'GET', url: formUrl });
    expect(inactive.json()).toEqual({ status: 'INACTIVE', title: 'Acme', company: { tradeName: 'Acme', logoUrl } });
    expect((await app.inject({ method: 'GET', url: logoUrl })).rawPayload).toEqual(image);

    await forms.remove({ userId: seed.ownerId, companyId: seed.companyId }, form.id, updated.version);
    read.mockClear();
    expect((await app.inject({ method: 'GET', url: formUrl })).statusCode).toBe(404);
    const deleted = await app.inject({ method: 'GET', url: logoUrl });
    expect(deleted.statusCode).toBe(404);
    expect(deleted.headers['cache-control']).toBe('no-store');
    expect(read).not.toHaveBeenCalled();
  });

  it('retorna 404 seguro para miniatura ausente ou indisponível', async () => {
    const formUrl = `/public/forms/${form.slug}`;
    const logoUrl = `${formUrl}/logo`;
    const view = await app.inject({ method: 'GET', url: formUrl });
    expect(view.json()).toMatchObject({ company: { logoUrl: null } });
    const absent = await app.inject({ method: 'GET', url: logoUrl });
    expect(absent.statusCode).toBe(404);
    const { key, bucket } = await attachLogo();
    vi.spyOn(app.get(R2StorageService), 'readFinalObject').mockRejectedValue(new Error(`${bucket}/${key}`));
    const unavailable = await app.inject({ method: 'GET', url: logoUrl });
    expect(unavailable.statusCode).toBe(404);
    expect(unavailable.headers['cache-control']).toBe('no-store');
    expect(unavailable.headers.location).toBeUndefined();
    expect(unavailable.body).not.toContain(key);
    expect(unavailable.body).not.toContain(bucket);
  });
});
