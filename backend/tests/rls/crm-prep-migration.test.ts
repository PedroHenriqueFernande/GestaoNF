// backend/tests/rls/crm-prep-migration.test.ts
// Spec RLS 04, R2 e R6: objetos da migration aditiva (função app_form_slugs_taken e colunas de lease do logo).
import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { contextualClient } from '../../src/database/contextual-client.js';
import { runWithContext } from '../../src/database/tenant-context.js';
import { CrmModule } from '../../src/crm/crm.module.js';
import { createFormSchema } from '../../src/crm/form.schemas.js';
import { FormsService } from '../../src/crm/forms.service.js';
import { createHttpApp, createTestDatabase, roleClientsOf, seedCompany } from '../helpers/crm-test-env.js';
import { companyContext, withCallerContext, type InContext } from './context-kit.js';
import { expectPgError } from './pg-error.js';

const fixed = [{ id: 'name', system: true, label: 'Nome' }, { id: 'phone', system: true, label: 'Telefone' }, { id: 'email', system: true, label: 'E-mail' }];
let env: Awaited<ReturnType<typeof createTestDatabase>>;
let app: NestFastifyApplication;
let forms: InContext<FormsService>;
let a: Awaited<ReturnType<typeof seedCompany>>, b: typeof a;
beforeAll(async () => {
  env = await createTestDatabase('rls_crm_prep'); await env.migrate();
  a = await seedCompany(env.db, 'A'); b = await seedCompany(env.db, 'B');
  app = await createHttpApp(env.db, CrmModule);
  forms = withCallerContext(app.get(FormsService));
}, 60_000);
afterAll(async () => { await app?.close(); await env?.drop(); });

/** Formulário mínimo pelo serviço (o insert direto exigiria as colunas de comando e hash). */
const insertForm = (company: typeof a, slug: string) =>
  forms.create({ userId: company.ownerId, companyId: company.companyId }, createFormSchema.parse({ name: slug, slug, fields: fixed }), randomUUID());

describe('Spec 04, R2 e R6: migration aditiva', () => {
  it('app_form_slugs_taken devolve slugs de todas as empresas, com o prefixo escapado e só para gestaonf_app', async () => {
    await insertForm(a, 'contato-a');
    await insertForm(b, 'contato-b');
    await insertForm(b, 'outro');
    const app = contextualClient(roleClientsOf(env.db).appClient);
    const slugs = await runWithContext(companyContext(a.companyId, a.ownerId), () => app.unsafe("select * from public.app_form_slugs_taken('contato')"));
    expect(slugs.map((row) => row.app_form_slugs_taken).sort()).toEqual(['contato-a', 'contato-b']);
    expect(await runWithContext(companyContext(a.companyId, a.ownerId), () => app.unsafe("select * from public.app_form_slugs_taken('%')"))).toEqual([]);
    const [grant] = await env.client`select has_function_privilege('public', 'public.app_form_slugs_taken(text)', 'execute') as pub,
      has_function_privilege('gestaonf_app', 'public.app_form_slugs_taken(text)', 'execute') as app`;
    expect(grant).toEqual({ pub: false, app: true });
  });
  it('sem contexto, a função falha como app_resolve_public_form', async () => {
    await expectPgError(roleClientsOf(env.db).appClient`select * from public.app_form_slugs_taken('x')`, '42501');
  });
  it('app_resolve_submission_form devolve o formulário excluído; só gestaonf_app executa; sem contexto dá 42501 (R2b)', async () => {
    const form = await insertForm(a, 'envio-excluido');
    await forms.remove({ userId: a.ownerId, companyId: a.companyId }, form.id, form.version);
    const app = contextualClient(roleClientsOf(env.db).appClient);
    const rows = await runWithContext({ kind: 'public', userId: null, companyIds: [] }, () => app.unsafe("select form_id, company_id from public.app_resolve_submission_form('envio-excluido')"));
    expect(rows.map((row) => ({ ...row }))).toEqual([{ form_id: form.id, company_id: a.companyId }]);
    const hidden = await runWithContext({ kind: 'public', userId: null, companyIds: [] }, () => app.unsafe("select * from public.app_resolve_public_form('envio-excluido')"));
    expect(hidden).toEqual([]);
    const [grant] = await env.client`select has_function_privilege('public', 'public.app_resolve_submission_form(text)', 'execute') as pub,
      has_function_privilege('gestaonf_app', 'public.app_resolve_submission_form(text)', 'execute') as app`;
    expect(grant).toEqual({ pub: false, app: true });
    await expectPgError(roleClientsOf(env.db).appClient`select * from public.app_resolve_submission_form('x')`, '42501');
  });
  it('company_logo_files ganha lease_token e lease_until anuláveis', async () => {
    const cols = await env.client`select column_name, is_nullable, data_type from information_schema.columns
      where table_name = 'company_logo_files' and column_name in ('lease_token', 'lease_until') order by 1`;
    expect(cols.map((row) => ({ ...row }))).toEqual([
      { column_name: 'lease_token', is_nullable: 'YES', data_type: 'uuid' },
      { column_name: 'lease_until', is_nullable: 'YES', data_type: 'timestamp with time zone' },
    ]);
  });
});
