// backend/tests/rls/links-definers.test.ts
import { createHash, randomBytes } from 'node:crypto';
import type { Sql } from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { contextualClient } from '../../src/database/contextual-client.js';
import { runWithContext, type TenantContext } from '../../src/database/tenant-context.js';
import { createTestDatabase, roleClientsOf } from '../helpers/crm-test-env.js';
import { seedInvitation } from '../helpers/users-test-kit.js';
import { seedForm, seedLinks, type LinksMatrix } from './links-seed.js';
import { expectPgError } from './pg-error.js';

let env: Awaited<ReturnType<typeof createTestDatabase>>;
let app: Sql;
let m: LinksMatrix;
const user = (userId: string): TenantContext => ({ kind: 'user', userId, companyIds: [] });
const pub: TenantContext = { kind: 'public', userId: null, companyIds: [] };
const run = (ctx: TenantContext, query: string, params: unknown[] = []) => runWithContext(ctx, () => app.unsafe(query, params as never[]));

beforeAll(async () => {
  env = await createTestDatabase('rls_links_definers');
  await env.migrate();
  m = await seedLinks(env.db);
  app = contextualClient(roleClientsOf(env.db).appClient);
}, 90_000);
afterAll(async () => { await env?.drop(); });

describe('R5: funções de contexto sem erro com conjunto vazio', () => {
  it('devolvem {} no contexto só de usuário e dão erro sem contexto', async () => {
    expect(await run(user(m.u), 'select public.app_company_ids_or_empty() as c, public.app_account_ids() as a')).toEqual([{ c: [], a: [] }]);
    await expectPgError(app.unsafe('select public.app_account_ids()'), '42501', 'rls_context_missing');
  });
});

describe('T-L3: app_user_memberships', () => {
  it('devolve todos os vínculos do usuário do contexto, com os estados', async () => {
    expect(await run(user(m.ownerA), 'select company_id, account_id, link_active, company_active from public.app_user_memberships() order by company_active desc')).toEqual([
      { company_id: m.a1, account_id: m.accountA, link_active: true, company_active: true },
      { company_id: m.a2, account_id: m.accountA, link_active: true, company_active: false },
    ]);
    const rows = await run(user(m.u), 'select company_id from public.app_user_memberships()');
    expect(rows.map((r) => r.company_id).sort()).toEqual([m.a1, m.b1].sort());
  });
  it('nunca traz vínculo de outro usuário; public devolve vazio; sem contexto dá erro', async () => {
    expect((await run(user(m.v), 'select company_id from public.app_user_memberships()')).map((r) => r.company_id)).toEqual([m.a2]);
    expect(await run(pub, 'select * from public.app_user_memberships()')).toEqual([]);
    await expectPgError(app.unsafe('select * from public.app_user_memberships()'), '42501', 'rls_context_missing');
  });
  it('só as colunas do contrato', async () => {
    const [row] = await run(user(m.v), 'select * from public.app_user_memberships()');
    expect(Object.keys(row).sort()).toEqual(['account_id', 'company_active', 'company_id', 'link_active']);
  });
});

describe('T-L3: app_user_company_count', () => {
  it('conta vínculos ACTIVE em qualquer status de empresa e devolve só o número', async () => {
    expect(await run(pub, 'select public.app_user_company_count($1) as n', [m.v])).toEqual([{ n: 1 }]);
    expect(await run(user(m.u), 'select public.app_user_company_count($1) as n', [m.u])).toEqual([{ n: 2 }]);
    expect(await run(pub, 'select public.app_user_company_count($1) as n', ['00000000-0000-4000-8000-000000000000'])).toEqual([{ n: 0 }]);
  });
  it('sem contexto dá erro', async () => {
    await expectPgError(app.unsafe('select public.app_user_company_count($1)', [m.u]), '42501', 'rls_context_missing');
  });
});

describe('T-L3: app_resolve_invitation', () => {
  it('resolve pelo hash, sem listar e sem colunas extras', async () => {
    const token = randomBytes(32).toString('base64url');
    const hash = createHash('sha256').update(token).digest('hex');
    const invite = await seedInvitation(env.db, { accountId: m.accountA, ownerId: m.ownerA }, { name: 'Pessoa', email: 'pessoa@example.test', companyIds: [m.a1] });
    await env.client.unsafe('update user_invitations set token_hash = $1 where id = $2', [hash, invite.id]);
    expect(await run(pub, 'select * from public.app_resolve_invitation($1)', [hash])).toEqual([{ invitation_id: invite.id, account_id: m.accountA }]);
    expect(await run(pub, 'select * from public.app_resolve_invitation($1)', ['0'.repeat(64)])).toEqual([]);
    expect(await run(pub, 'select * from public.app_resolve_invitation($1)', [''])).toEqual([]);
    await expectPgError(app.unsafe('select * from public.app_resolve_invitation($1)', [hash]), '42501', 'rls_context_missing');
  });
});

describe('T-L3: app_resolve_public_form', () => {
  it('resolve slug ativo; excluído ou inexistente devolve vazio', async () => {
    const formId = await seedForm(env.db, m.a1, m.ownerA, 'contato-a1');
    await seedForm(env.db, m.a1, m.ownerA, 'excluido-a1', true);
    expect(await run(pub, 'select * from public.app_resolve_public_form($1)', ['contato-a1'])).toEqual([{ form_id: formId, company_id: m.a1 }]);
    expect(await run(pub, 'select * from public.app_resolve_public_form($1)', ['excluido-a1'])).toEqual([]);
    expect(await run(pub, 'select * from public.app_resolve_public_form($1)', ['%'])).toEqual([]);
    await expectPgError(app.unsafe('select * from public.app_resolve_public_form($1)', ['contato-a1']), '42501', 'rls_context_missing');
  });
});

describe('R7: execução só para gestaonf_app', () => {
  it('PUBLIC não executa as 6 funções', async () => {
    const rows = await env.client.unsafe(`select p.proname, has_function_privilege('public', p.oid, 'EXECUTE') as pub,
        has_function_privilege('gestaonf_app', p.oid, 'EXECUTE') as app, p.prosecdef as definer
      from pg_proc p join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'public' and p.proname in ('app_company_ids_or_empty','app_account_ids','app_user_memberships','app_user_company_count','app_resolve_invitation','app_resolve_public_form')
      order by 1`);
    expect(rows).toEqual([
      { proname: 'app_account_ids', pub: false, app: true, definer: false },
      { proname: 'app_company_ids_or_empty', pub: false, app: true, definer: false },
      { proname: 'app_resolve_invitation', pub: false, app: true, definer: true },
      { proname: 'app_resolve_public_form', pub: false, app: true, definer: true },
      { proname: 'app_user_company_count', pub: false, app: true, definer: true },
      { proname: 'app_user_memberships', pub: false, app: true, definer: true },
    ]);
  });
});
