import { asCompany, withCallerContext, type InContext } from './rls/context-kit.js';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { INestApplicationContext } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { CrmModule } from '../src/crm/crm.module.js';
import { FormsService } from '../src/crm/forms.service.js';
import { LeadCaptureService } from '../src/crm/lead-capture.service.js';
import { createFormSchema, formListSchema, updateFormSchema, withSuffix } from '../src/crm/form.schemas.js';
import { createContext, createTestDatabase, seedCompany } from './helpers/crm-test-env.js';

const fixed = [
  { id: 'name', system: true, label: 'Nome' },
  { id: 'phone', system: true, label: 'Telefone/WhatsApp' },
  { id: 'email', system: true, label: 'E-mail' },
];
let env: Awaited<ReturnType<typeof createTestDatabase>>;
let app: INestApplicationContext;
let forms: InContext<FormsService>;
let seed: Awaited<ReturnType<typeof seedCompany>>;

const ctx = () => ({ userId: seed.ownerId, companyId: seed.companyId });
const create = (name: string, slug?: string, key = randomUUID()) => forms.create(ctx(), createFormSchema.parse({ name, fields: fixed, slug }), key);

beforeAll(async () => {
  env = await createTestDatabase('crm_forms');
  await env.migrate();
  app = await createContext(env.db, CrmModule);
  forms = withCallerContext(app.get(FormsService));
});
afterAll(async () => {
  try {
    await app?.close();
  } finally {
    await env?.drop();
  }
});
beforeEach(async () => { seed = await seedCompany(env.db, 'Acme'); });

describe('criação e slug dos formulários', () => {
  it('gera o slug do nome e devolve a definição ativa sem dados de idempotência', async () => {
    const suffix = seed.companyId.slice(0, 6);
    const form = await create(`Orçamento Rápido ${suffix}`);
    expect(form).toMatchObject({ slug: `orcamento-rapido-${suffix}`, status: 'ACTIVE', version: 1 });
    for (const key of ['commandNamespace', 'idempotencyKey', 'requestHash']) expect(form).not.toHaveProperty(key);
  });
  it('usa uma sugestão livre quando o slug automático já existe', async () => {
    const base = `promo-${randomUUID().slice(0, 8)}`;
    await create('Original', base);
    expect((await create(base)).slug).toBe(`${base}-2`);
    await expect(create('Outro', base)).rejects.toMatchObject({ status: 409, response: { code: 'SLUG_TAKEN', suggestion: `${base}-3` } });
  });
  it('encontra colisões entre sufixos de slugs de 60 caracteres', async () => {
    const base = `longo-${randomUUID().slice(0, 8)}`.padEnd(60, 'x');
    await create('Original', base);
    await create('Segunda', withSuffix(base, 2));
    expect(await forms.suggestSlug(ctx(), base)).toEqual({ slug: base, available: false, suggestion: withSuffix(base, 3), reason: 'TAKEN' });
    expect((await create(base)).slug).toBe(withSuffix(base, 3));
  });
  it('recusa slug reservado e sugere uma variação para nomes curtos', async () => {
    await expect(create('Campanha', 'formularios')).rejects.toMatchObject({
      response: { code: 'SLUG_TAKEN', reason: 'RESERVED', message: 'Este link não está disponível.' },
    });
    expect(await forms.suggestSlug(ctx(), 'admin')).toEqual({ slug: 'admin', available: false, suggestion: 'admin-2', reason: 'RESERVED' });
    expect((await create('É')).slug).toBe('formulario-2');
  });
  it('preserva a reserva do slug após exclusão', async () => {
    const slug = `del-${randomUUID().slice(0, 8)}`;
    const form = await create('Excluir', slug);
    await forms.remove(ctx(), form.id, form.version);
    await expect(create('Outro', slug)).rejects.toMatchObject({ response: { code: 'SLUG_TAKEN' } });
  });
  it('cria um só formulário por chave e recusa reutilização com corpo diferente', async () => {
    const key = randomUUID();
    const name = `Duplo ${randomUUID().slice(0, 6)}`;
    const [first, repeated] = await Promise.all([create(name, undefined, key), create(name, undefined, key)]);
    expect(repeated.id).toBe(first.id);
    await expect(create('Outro', undefined, key)).rejects.toMatchObject({ status: 409, response: { code: 'IDEMPOTENCY_CONFLICT' } });
  });
  it('resolve como 409 a disputa de slug explícito por duas empresas', async () => {
    const slug = `corrida-${randomUUID().slice(0, 8)}`;
    const other = await seedCompany(env.db);
    const input = createFormSchema.parse({ name: 'Disputa', slug, fields: fixed });
    const results = await Promise.allSettled([
      forms.create(ctx(), input, randomUUID()),
      forms.create({ userId: other.ownerId, companyId: other.companyId }, input, randomUUID()),
    ]);
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    const rejected = results.find((result) => result.status === 'rejected');
    expect(rejected?.reason).toMatchObject({ status: 409, response: { code: 'SLUG_TAKEN', suggestion: `${slug}-2` } });
  });
  it('informa se um slug está disponível', async () => {
    const slug = `sug-${randomUUID().slice(0, 8)}`;
    expect(await forms.suggestSlug(ctx(), slug)).toEqual({ slug, available: true, suggestion: null });
    await create('Criar', slug);
    expect(await forms.suggestSlug(ctx(), slug)).toEqual({ slug, available: false, suggestion: `${slug}-2`, reason: 'TAKEN' });
  });
});

describe('edição, exclusão e listagem', () => {
  it('incrementa a versão no PATCH e recusa uma versão anterior', async () => {
    const form = await create('Versão');
    const updated = await forms.update(ctx(), form.id, updateFormSchema.parse({ expectedVersion: 1, status: 'INACTIVE' }));
    expect(updated).toMatchObject({ status: 'INACTIVE', version: 2, slug: form.slug });
    await expect(forms.update(ctx(), form.id, updateFormSchema.parse({ expectedVersion: 1, name: 'Outro' }))).rejects.toMatchObject({ status: 409 });
  });
  it('oculta excluídos da lista e detalhe e os preserva nas opções', async () => {
    const form = await create('Excluir');
    await forms.remove(ctx(), form.id, form.version);
    expect((await forms.list(ctx(), formListSchema.parse({}))).items.map(({ id }) => id)).not.toContain(form.id);
    await expect(forms.get(ctx(), form.id)).rejects.toMatchObject({ status: 404 });
    // R15: `options` recebe só as empresas do filtro; em produção o guard abre o contexto do usuário, aqui o teste o abre.
    const options = await asCompany(seed.companyId, seed.ownerId, () => forms.options([seed.companyId]));
    expect(options.items).toContainEqual(expect.objectContaining({ id: form.id, deleted: true }));
  });
  it('restringe detalhe, edição e exclusão à empresa', async () => {
    const form = await create('Isolado');
    const other = await seedCompany(env.db, 'Outra');
    const outsider = { userId: other.ownerId, companyId: other.companyId };
    await expect(forms.get(outsider, form.id)).rejects.toMatchObject({ status: 404 });
    await expect(forms.update(outsider, form.id, updateFormSchema.parse({ expectedVersion: 1, name: 'Outro' }))).rejects.toMatchObject({ status: 404 });
    await expect(forms.remove(outsider, form.id, form.version)).rejects.toMatchObject({ status: 404 });
  });
  it('retorna a contagem e a última entrada sem carregar a definição dos campos', async () => {
    const form = await create('Contagem');
    const filter = formListSchema.parse({ search: 'Contagem' });
    const [before] = (await forms.list(ctx(), filter)).items;
    expect(before).toMatchObject({ id: form.id, entryCount: 0, lastEntryAt: null });
    expect(before).not.toHaveProperty('fields');

    const capture = withCallerContext(app.get(LeadCaptureService));
    await env.db.transaction((tx) => capture.captureFormInTx(tx, {
      companyId: seed.companyId, formId: form.id, formName: form.name,
      profile: { name: 'Lia', email: 'lia@example.test', phone: '11 98888-1111', phoneKey: '5511988881111' },
      utm: {}, formResponse: {}, key: randomUUID(), hash: 'b'.repeat(64),
    }));
    const [after] = (await forms.list(ctx(), filter)).items;
    expect(after).toMatchObject({ id: form.id, entryCount: 1, lastEntryAt: expect.any(Date) });
  });
  it('usa o nome fantasia no contexto do preview', async () => {
    expect(await forms.previewContext(ctx())).toMatchObject({
      company: { tradeName: 'Acme', logoUrl: null },
      consentText: expect.stringContaining('a Acme use'),
      defaultThankYouMessage: expect.stringContaining('a Acme entrará'),
    });
  });
});
