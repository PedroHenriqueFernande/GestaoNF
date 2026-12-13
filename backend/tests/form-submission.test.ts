import { withCallerContext, type InContext } from './rls/context-kit.js';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { INestApplicationContext } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import * as s from '@gestaonf/database/schema';
import { CrmModule } from '../src/crm/crm.module.js';
import { FormsService } from '../src/crm/forms.service.js';
import { FormSubmissionService } from '../src/crm/form-submission.service.js';
import { LeadCaptureService } from '../src/crm/lead-capture.service.js';
import { createFormSchema, updateFormSchema } from '../src/crm/form.schemas.js';
import { createLeadSchema } from '../src/crm/crm.schemas.js';
import { createContext, createTestDatabase, seedCompany } from './helpers/crm-test-env.js';

let env: Awaited<ReturnType<typeof createTestDatabase>>, app: INestApplicationContext;
let forms: InContext<FormsService>, subs: FormSubmissionService, capture: InContext<LeadCaptureService>;
let seed: Awaited<ReturnType<typeof seedCompany>>, form: Awaited<ReturnType<FormsService['create']>>;
let consentVersion: string;
const ctx = () => ({ userId: seed.ownerId, companyId: seed.companyId });
const fixed = [{ id: 'name', system: true, label: 'Nome' }, { id: 'phone', system: true, label: 'Telefone/WhatsApp' }, { id: 'email', system: true, label: 'E-mail' }];
const extra = randomUUID();
const numberField = randomUUID();
let ipSuffix = 0;
const ip = () => `198.51.100.${++ipSuffix}`;
const body = (answers: Record<string, unknown> = {}, over: object = {}) => ({ formVersion: form.version, consent: true, consentVersion,
  answers: { name: 'Lia', phone: '(11) 98888-1111', email: 'lia@x.com', ...answers }, utm: { source: 'instagram', campaign: 'bf' }, ...over });
const send = (b: object, key = randomUUID()) => subs.submit(form.slug, b, key, ip());
const entries = () => env.db.select().from(s.crmLeadEntries).where(and(eq(s.crmLeadEntries.companyId, seed.companyId), eq(s.crmLeadEntries.formId, form.id)));
const manual = (lead: object) => capture.create(ctx(), createLeadSchema.parse({ lead }), randomUUID());

beforeAll(async () => {
  env = await createTestDatabase('form_submission'); await env.migrate();
  app = await createContext(env.db, CrmModule);
  forms = withCallerContext(app.get(FormsService)); subs = app.get(FormSubmissionService); capture = withCallerContext(app.get(LeadCaptureService));
});
afterAll(async () => { await app?.close(); await env?.drop(); });
beforeEach(async () => {
  seed = await seedCompany(env.db, 'Acme');
  form = await forms.create(ctx(), createFormSchema.parse({
    name: 'Campanha interna', fields: [
      ...fixed,
      { id: extra, kind: 'SHORT_TEXT', label: 'Empresa', required: false },
      { id: numberField, kind: 'NUMBER', label: 'Quantidade', required: false },
    ],
  }), randomUUID());
  const definition = await subs.view(form.slug);
  if (definition.status !== 'ACTIVE') throw new Error('O formulário de teste deve estar ativo');
  consentVersion = definition.consentVersion;
});

describe('leitura pública (Spec §6.2)', () => {
  it('ativo: sem nome interno, título cai no nome fantasia, fixos obrigatórios', async () => {
    const v = await subs.view(form.slug);
    expect(v).toMatchObject({ status: 'ACTIVE', title: 'Acme', version: 1, company: { tradeName: 'Acme', logoUrl: null } });
    expect(JSON.stringify(v)).not.toContain('Campanha interna');
    expect(JSON.stringify(v)).not.toContain(seed.companyId);
    expect(v.status === 'ACTIVE' && v.fields.slice(0, 3).every(f => f.required)).toBe(true);
  });
  it('inativo mostra INACTIVE e empresa indisponível mostra UNAVAILABLE; excluído e inexistente dão 404', async () => {
    await forms.update(ctx(), form.id, updateFormSchema.parse({ expectedVersion: 1, status: 'INACTIVE' }));
    expect((await subs.view(form.slug)).status).toBe('INACTIVE');
    const other = await forms.create(ctx(), createFormSchema.parse({ name: 'Outro', fields: fixed }), randomUUID());
    await env.db.update(s.companies).set({ status: 'INACTIVE' }).where(eq(s.companies.id, seed.companyId));
    expect((await subs.view(other.slug)).status).toBe('UNAVAILABLE');
    await env.db.update(s.companies).set({ status: 'ACTIVE' }).where(eq(s.companies.id, seed.companyId));
    await forms.remove(ctx(), other.id, other.version);
    await expect(subs.view(other.slug)).rejects.toMatchObject({ status: 404 });
    await expect(subs.view('nao-existe-' + randomUUID().slice(0, 6))).rejects.toMatchObject({ status: 404 });
  });
});

describe('envio (Spec §7)', () => {
  it('grava entrada FORM com snapshot, consentimento e UTMs; card sem responsável', async () => {
    expect(await send(body({ [extra]: 'Acme Ltda' }))).toMatchObject({ created: true, contactReused: false });
    const [e] = await entries();
    expect(e).toMatchObject({ captureKind: 'FORM', utmSource: 'instagram', utmCampaign: 'bf', actorUserId: null });
    const resp = e.formResponse as { formVersion: number; answers: { fieldId: string; label: string; value: unknown }[]; consent: { text: string; acceptedAt: string } };
    expect(resp.formVersion).toBe(1);
    expect(resp.answers.find(a => a.fieldId === extra)).toMatchObject({ label: 'Empresa', value: 'Acme Ltda' });
    expect(resp.consent.text).toBe('Concordo que a Acme use meus dados para entrar em contato sobre este pedido.');
    expect(Number.isNaN(Date.parse(resp.consent.acceptedAt))).toBe(false);
    const [card] = await env.db.select().from(s.crmOpportunities).where(eq(s.crmOpportunities.originEntryId, e.id));
    expect(card).toMatchObject({ title: 'Campanha interna', assignedUserId: null, primaryServiceId: null, commercialStatus: 'NEW' });
    expect(await env.db.select().from(s.customers).where(eq(s.customers.companyId, seed.companyId))).toHaveLength(0);
  });
  it('mesma chave e mesmo corpo: uma entrada; corpo diferente: IDEMPOTENCY_CONFLICT', async () => {
    const key = randomUUID();
    expect((await send(body(), key)).created).toBe(true);
    expect((await send(body(), key)).created).toBe(false);
    expect(await entries()).toHaveLength(1);
    await expect(send(body({ name: 'Outra' }), key)).rejects.toMatchObject({ response: { code: 'IDEMPOTENCY_CONFLICT' } });
  });
  it('reconhece valores normalizados no replay após editar, desativar e excluir o formulário', async () => {
    const key = randomUUID();
    const original = body({ name: ' Lia ', email: ' LIA@X.COM ', [numberField]: ' 1,5 ', [extra]: '' });
    const replay = body({ name: 'Lia', email: 'lia@x.com', [numberField]: '1.5' });
    expect((await send(original, key)).created).toBe(true);

    const addedField = randomUUID();
    const edited = await forms.update(ctx(), form.id, updateFormSchema.parse({
      expectedVersion: 1, name: 'Campanha renomeada',
      fields: [...fixed, { id: addedField, kind: 'SHORT_TEXT', label: 'Novo campo', required: false }],
    }));
    expect(await send(replay, key)).toEqual({ created: false });
    await expect(send(body({ [numberField]: '1.5', [addedField]: null }), key))
      .rejects.toMatchObject({ response: { code: 'IDEMPOTENCY_CONFLICT' } });
    const inactive = await forms.update(ctx(), form.id, updateFormSchema.parse({ expectedVersion: edited.version, status: 'INACTIVE' }));
    expect(await send(replay, key)).toEqual({ created: false });
    await forms.remove(ctx(), form.id, inactive.version);
    expect(await send(replay, key)).toEqual({ created: false });
    await expect(send(body({ [numberField]: '1.6' }), key)).rejects.toMatchObject({ response: { code: 'IDEMPOTENCY_CONFLICT' } });
    expect(await entries()).toHaveLength(1);
  });
  it('honeypot preenchido não grava nada', async () => {
    expect((await send(body({}, { website: 'http://spam' }))).created).toBe(false);
    expect(await entries()).toHaveLength(0);
  });
  it('versão diferente dá FORM_CHANGED; inativo dá FORM_INACTIVE; excluído dá 404', async () => {
    await expect(send(body({}, { formVersion: 99 }))).rejects.toMatchObject({ response: { code: 'FORM_CHANGED' } });
    const u = await forms.update(ctx(), form.id, updateFormSchema.parse({ expectedVersion: 1, status: 'INACTIVE' }));
    await expect(send(body({}, { formVersion: u.version }))).rejects.toMatchObject({ response: { code: 'FORM_INACTIVE' } });
    await forms.remove(ctx(), form.id, u.version);
    await expect(send(body({}, { formVersion: u.version }))).rejects.toMatchObject({ status: 404 });
  });
  it('snapshot não muda depois de editar o formulário', async () => {
    await send(body({ [extra]: 'X' }));
    await forms.update(ctx(), form.id, updateFormSchema.parse({ expectedVersion: 1, fields: [...fixed, { id: extra, kind: 'SHORT_TEXT', label: 'Razão social', required: false }] }));
    const [e] = await entries();
    expect((e.formResponse as { answers: { fieldId: string; label: string }[] }).answers.find(a => a.fieldId === extra)?.label).toBe('Empresa');
  });
});

describe('match de contato (D12, D28)', () => {
  it('telefone em formato diferente reaproveita o contato e não o altera', async () => {
    const m = await manual({ name: 'Lia Antiga', phone: '+55 11 98888-1111', email: 'antiga@x.com' });
    const [before] = await env.db.select().from(s.crmContacts).where(eq(s.crmContacts.id, m.leadId));
    expect(await send(body())).toMatchObject({ contactReused: true });
    const [after] = await env.db.select().from(s.crmContacts).where(eq(s.crmContacts.id, m.leadId));
    expect(after).toEqual(before);
  });
  it('e-mail com caixa e espaços diferentes reaproveita', async () => {
    await manual({ name: 'Lia', email: 'lia@x.com' });
    expect(await send(body({ email: '  LIA@X.com ', phone: '(21) 97777-0000' }))).toMatchObject({ contactReused: true });
  });
  it('telefone em um contato e e-mail em outro: contato novo', async () => {
    await manual({ name: 'A', phone: '11988881111' }); await manual({ name: 'B', email: 'lia@x.com' });
    expect(await send(body())).toMatchObject({ contactReused: false });
  });
  it('dois contatos com o mesmo telefone: contato novo', async () => {
    await manual({ name: 'A', phone: '11988881111' }); await manual({ name: 'B', phone: '(11) 98888-1111' });
    expect(await send(body({ email: 'nova@x.com' }))).toMatchObject({ contactReused: false });
  });
  it('contato arquivado é ignorado', async () => {
    const m = await manual({ name: 'Arq', phone: '11988881111' });
    await env.db.update(s.crmContacts).set({ archivedAt: new Date() }).where(eq(s.crmContacts.id, m.leadId));
    expect(await send(body())).toMatchObject({ contactReused: false });
  });
  it('cliente com o mesmo e-mail não é consultado nem alterado', async () => {
    const [c] = await env.db.insert(s.customers).values({ companyId: seed.companyId, name: 'Cliente Lia', kind: 'PF', taxId: '12345678901', email: 'lia@x.com' }).returning();
    expect(await send(body())).toMatchObject({ contactReused: false });
    const [after] = await env.db.select().from(s.customers).where(eq(s.customers.id, c.id));
    expect(after).toEqual(c);
  });
});
