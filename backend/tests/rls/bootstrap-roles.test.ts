import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import postgres from 'postgres';
import type { Sql } from 'postgres';
import { bootstrapRoles, credentialsFrom, ensureRole, retryConcurrentRoleUpdate, rolesForTarget, rolesFromEnvironment, scramVerifier } from '../../scripts/db-bootstrap-roles.js';
import { createTestDatabase } from '../helpers/crm-test-env.js';

describe('credenciais dos papéis', () => {
  it('lê nome e senha da URL', () => {
    expect(credentialsFrom('DATABASE_URL', 'postgresql://gestaonf_app:s%40nha@h:5432/db', 'gestaonf_app')).toEqual({ name: 'gestaonf_app', password: 's@nha' });
  });
  it('recusa URL ausente, papel trocado ou sem senha, sem expor a senha', () => {
    expect(() => credentialsFrom('DATABASE_URL', undefined, 'gestaonf_app')).toThrow('DATABASE_URL não definida');
    expect(() => credentialsFrom('DATABASE_URL', 'postgresql://gestaonf:segredo@h/db', 'gestaonf_app')).toThrow('deve usar o papel gestaonf_app');
    expect(() => credentialsFrom('SYSTEM_DATABASE_URL', 'postgresql://gestaonf_system@h/db', 'gestaonf_system')).toThrow('sem senha');
    try { credentialsFrom('DATABASE_URL', 'postgresql://gestaonf:segredo@h/db', 'gestaonf_app'); } catch (error) { expect(String(error)).not.toContain('segredo'); }
  });
  it('R1/R29: alvo local usa as senhas das URLs no mesmo banco; alvo remoto não lê senha', () => {
    const local = 'postgresql://gestaonf:x@127.0.0.1:5173/gestaonf';
    const env = { DATABASE_URL: 'postgresql://gestaonf_app:app_local@127.0.0.1:5173/gestaonf', SYSTEM_DATABASE_URL: 'postgresql://gestaonf_system:system_local@127.0.0.1:5173/gestaonf' };
    expect(rolesForTarget(local, env)).toEqual([
      { name: 'gestaonf_app', password: { kind: 'verifier', password: 'app_local' } },
      { name: 'gestaonf_system', password: { kind: 'verifier', password: 'system_local' } },
    ]);
    expect(() => rolesForTarget(local, { ...env, DATABASE_URL: 'postgresql://gestaonf_app:app_local@outro:5432/gestaonf' })).toThrow('outro banco');
    expect(() => rolesForTarget(local, { SYSTEM_DATABASE_URL: env.SYSTEM_DATABASE_URL })).toThrow('DATABASE_URL não definida');
    expect(rolesForTarget('postgresql://dono:x@ep-a.neon.tech/neondb', {})).toEqual([
      { name: 'gestaonf_app', password: { kind: 'provider' } },
      { name: 'gestaonf_system', password: { kind: 'provider' } },
    ]);
  });
  it('verificador SCRAM no formato do pg_authid, sem a senha; recusa senha fora de ASCII imprimível', () => {
    const salt = Buffer.alloc(16, 1);
    const verifier = scramVerifier('senha_local_1', salt);
    expect(verifier).toMatch(/^SCRAM-SHA-256\$4096:[A-Za-z0-9+/=]{24}\$[A-Za-z0-9+/=]{44}:[A-Za-z0-9+/=]{44}$/);
    expect(verifier).not.toContain('senha_local_1');
    expect(scramVerifier('senha_local_1', salt)).toBe(verifier);
    expect(() => scramVerifier('senha com espaço')).toThrow('ASCII');
  });
});

describe('retentativa de papel concorrente (papéis são do cluster)', () => {
  const concurrent = () => Object.assign(new Error('tuple concurrently updated'), { code: 'XX000' });

  /** Cliente falso de papel existente: o ALTER ROLE falha `failures` vezes com o erro dado e depois funciona. */
  function fakeClient(failures: number, error: () => Error) {
    const calls = { alter: 0, other: 0 };
    let template = 0;
    const sql = Object.assign(
      // 1º template: o papel existe; 2º: o GRANT montado; 3º: atributos conferidos.
      async () => [[{ found: 1 }], [{ statement: 'GRANT CONNECT ON DATABASE x TO y' }], [{ ok: true }]][Math.min(template++, 2)],
      { unsafe: async (query: string) => {
        if (query.startsWith('ALTER ROLE')) { calls.alter += 1; if (calls.alter <= failures) throw Object.assign(error(), { query }); } else calls.other += 1;
        return [];
      } },
    ) as unknown as Sql;
    return { sql, calls };
  }

  it('falha com XX000 duas vezes e depois funciona', async () => {
    const { sql, calls } = fakeClient(2, concurrent);
    expect(await ensureRole(sql, 'gestaonf_fake', { kind: 'verifier', password: 'senha-secreta' })).toBe('existing');
    expect(calls.alter).toBe(3);
  });
  it('outro código sobe na primeira tentativa, sem o texto do comando nem a senha', async () => {
    const { sql, calls } = fakeClient(1, () => Object.assign(new Error('permission denied'), { code: '42501' }));
    const error = await ensureRole(sql, 'gestaonf_fake', { kind: 'verifier', password: 'senha-secreta' }).then(() => null, (failure: unknown) => failure as Error & { code?: string });
    expect(calls.alter).toBe(1);
    expect(error?.code).toBe('42501');
    expect(String(error)).toContain('42501');
    expect(String(error)).not.toMatch(/senha-secreta|ALTER ROLE|SCRAM/);
    expect(Object.keys(error ?? {})).not.toContain('query');
  });
  it('XX000 persistente desiste depois de 5 tentativas, e XX000 de outra mensagem não repete', async () => {
    let attempts = 0;
    await expect(retryConcurrentRoleUpdate(async () => { attempts += 1; throw concurrent(); })).rejects.toThrow('tuple concurrently updated');
    expect(attempts).toBe(5);
    let other = 0;
    await expect(retryConcurrentRoleUpdate(async () => { other += 1; throw Object.assign(new Error('internal error'), { code: 'XX000' }); })).rejects.toThrow('internal error');
    expect(other).toBe(1);
  });
});

describe('bootstrap no banco', () => {
  let env: Awaited<ReturnType<typeof createTestDatabase>>;
  beforeAll(async () => { env = await createTestDatabase('rls_bootstrap'); });
  afterAll(async () => { await env?.drop(); });

  const probeRole = () => `gestaonf_probe_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
  const dropProbe = async (role: string) => {
    await env.client.unsafe(`REVOKE CONNECT ON DATABASE "${new URL(env.url).pathname.slice(1)}" FROM ${role}`);
    await env.client.unsafe(`DROP ROLE ${role}`);
  };
  const storedPassword = async (role: string) =>
    (await env.client.unsafe(`select rolpassword from pg_authid where rolname = '${role}'`))[0]?.rolpassword as string | undefined;

  it('é idempotente em corrida e deixa os atributos exigidos', async () => {
    const admin = process.env.CRM_TEST_DATABASE_URL ?? process.env.MIGRATION_DATABASE_URL!;
    await Promise.all([bootstrapRoles(admin, rolesFromEnvironment()), bootstrapRoles(admin, rolesFromEnvironment())]);
    const rows = await env.client.unsafe(`select rolname, rolcanlogin, rolsuper, rolbypassrls, rolinherit, rolcreatedb, rolcreaterole
      from pg_roles where rolname in ('gestaonf_app', 'gestaonf_system') order by rolname`);
    expect(rows).toEqual(['gestaonf_app', 'gestaonf_system'].map((rolname) => ({
      rolname, rolcanlogin: true, rolsuper: false, rolbypassrls: false, rolinherit: false, rolcreatedb: false, rolcreaterole: false })));
    const [app] = await env.appClient`select current_user as role`;
    const [system] = await env.systemClient`select current_user as role`;
    expect([app.role, system.role]).toEqual(['gestaonf_app', 'gestaonf_system']);
  });

  it('roda como dono sem superusuário com CREATEROLE, como o neondb_owner do Neon (R1)', async () => {
    // Papéis são do cluster: nomes únicos por execução e removidos no fim, sem resíduo com LOGIN.
    const suffix = randomUUID().replaceAll('-', '').slice(0, 12);
    const ownerRole = `gestaonf_neonlike_owner_${suffix}`, appRole = `gestaonf_neonlike_app_${suffix}`;
    const database = new URL(env.url).pathname.slice(1);
    const adminRole = decodeURIComponent(new URL(env.url).username);
    try {
      await env.client.unsafe(`CREATE ROLE ${ownerRole} LOGIN NOSUPERUSER NOBYPASSRLS CREATEROLE CREATEDB PASSWORD '${ownerRole}'`);
      await env.client.unsafe(`ALTER DATABASE "${database}" OWNER TO ${ownerRole}`);
      const url = new URL(env.url);
      url.username = ownerRole;
      url.password = ownerRole;
      const owner = postgres(url.toString(), { max: 1, onnotice: () => {} });
      try {
        await ensureRole(owner, appRole, { kind: 'verifier', password: 'neonlike_app_local_only' });
        await ensureRole(owner, appRole, { kind: 'verifier', password: 'neonlike_app_local_only' }); // segunda vez: ALTER pelo criador
      } finally {
        await owner.end();
      }
      const [role] = await env.client.unsafe(`select rolsuper, rolbypassrls, rolinherit, rolcreaterole from pg_roles where rolname = '${appRole}'`);
      expect(role).toEqual({ rolsuper: false, rolbypassrls: false, rolinherit: false, rolcreaterole: false });
    } finally {
      await env.client.unsafe(`ALTER DATABASE "${database}" OWNER TO "${adminRole}"`);
      // O papel de aplicação só existe se o teste chegou a criá-lo; o GRANT CONNECT do bootstrap precisa sair antes do DROP.
      await env.client.unsafe(`DO $do$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${appRole}') THEN EXECUTE format('REVOKE CONNECT ON DATABASE %I FROM %I', current_database(), '${appRole}'); END IF; END $do$`);
      await env.client.unsafe(`DROP ROLE IF EXISTS ${appRole}`);
      await env.client.unsafe(`DROP ROLE IF EXISTS ${ownerRole}`);
    }
  });

  it('R1 verifier: a senha nunca vai ao servidor; pg_authid guarda o verificador SCRAM e o login funciona', async () => {
    const role = probeRole(), password = 'verificador_local_only_1';
    const sent: string[] = [];
    const admin = postgres(env.url, { max: 1, onnotice: () => {}, debug: (_connection, query, parameters) => { sent.push(query, ...parameters.map(String)); } });
    try {
      await ensureRole(admin, role, { kind: 'verifier', password });
      await ensureRole(admin, role, { kind: 'verifier', password });
    } finally { await admin.end(); }
    try {
      expect(sent.some((text) => text.includes(password))).toBe(false);
      expect(await storedPassword(role)).toMatch(/^SCRAM-SHA-256\$4096:/);
      const url = new URL(env.url); url.username = role; url.password = password;
      const login = postgres(url.toString(), { max: 1, onnotice: () => {} });
      try { expect((await login`select current_user as role`)[0].role).toBe(role); } finally { await login.end(); }
    } finally { await dropProbe(role); }
  });

  it('R1 provider (Neon): cria com senha temporária e nunca troca a senha de papel existente', async () => {
    const role = probeRole();
    const admin = postgres(env.url, { max: 1, onnotice: () => {} });
    try {
      expect(await ensureRole(admin, role, { kind: 'provider' })).toBe('created');
      const first = await storedPassword(role);
      expect(first).toMatch(/^SCRAM-SHA-256\$/);
      expect(await ensureRole(admin, role, { kind: 'provider' })).toBe('existing');
      expect(await storedPassword(role)).toBe(first);
    } finally { await admin.end(); await dropProbe(role); }
  });
});
