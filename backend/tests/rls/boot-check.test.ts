// backend/tests/rls/boot-check.test.ts
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import postgres, { type Sql } from 'postgres';
import { assertRuntimeRole, bootCheckFailure } from '../../src/database/database-boot-check.js';
import { createTestDatabase } from '../helpers/crm-test-env.js';

// Papéis são do cluster: nomes únicos por execução e removidos no fim (sem resíduo com LOGIN).
const suffix = randomUUID().replaceAll('-', '').slice(0, 12);
const OWNER = `gestaonf_boot_owner_${suffix}`, MEMBER = `gestaonf_boot_member_${suffix}`, BYPASS = `gestaonf_boot_bypass_${suffix}`;

let env: Awaited<ReturnType<typeof createTestDatabase>>;
const opened: Sql[] = [];
const connectAs = (role: string) => {
  const url = new URL(env.url); url.username = role; url.password = role;
  const client = postgres(url.toString(), { max: 1, onnotice: () => {} }); opened.push(client); return client;
};

beforeAll(async () => {
  env = await createTestDatabase('rls_boot');
  await env.migrate();
  await env.client.unsafe(`CREATE ROLE ${OWNER} LOGIN PASSWORD '${OWNER}' NOSUPERUSER`);
  await env.client.unsafe(`CREATE ROLE ${MEMBER} LOGIN PASSWORD '${MEMBER}' NOSUPERUSER IN ROLE ${OWNER}`);
  await env.client.unsafe(`CREATE ROLE ${BYPASS} LOGIN PASSWORD '${BYPASS}' NOSUPERUSER BYPASSRLS`);
  await env.client.unsafe('CREATE TABLE boot_owned (id int)');
  await env.client.unsafe(`ALTER TABLE boot_owned OWNER TO ${OWNER}`);
});
afterAll(async () => {
  await Promise.all(opened.map((client) => client.end()));
  if (!env) return;
  const clusterUrl = env.url.replace(/\/[^/]+$/, '/postgres');
  try {
    // Os papéis de teste só têm vínculo com o banco temporário: derrubá-lo antes libera o DROP ROLE.
    await env.drop();
  } finally {
    const admin = postgres(clusterUrl, { max: 1, onnotice: () => {} });
    try {
      for (const role of [MEMBER, BYPASS, OWNER]) await admin.unsafe(`DROP ROLE IF EXISTS ${role}`);
    } finally { await admin.end(); }
  }
});

describe('regra pura', () => {
  const ok = { role: 'gestaonf_app', superuser: false, bypass_rls: false, owns_tables: false };
  it('ordena as falhas e aceita o papel certo', () => {
    expect(bootCheckFailure(undefined, 'gestaonf_app')).toBe('role_not_found');
    expect(bootCheckFailure({ ...ok, role: 'x' }, 'gestaonf_app')).toBe('unexpected_role');
    expect(bootCheckFailure({ ...ok, superuser: true }, 'gestaonf_app')).toBe('superuser');
    expect(bootCheckFailure({ ...ok, bypass_rls: true }, 'gestaonf_app')).toBe('bypass_rls');
    expect(bootCheckFailure({ ...ok, owns_tables: true }, 'gestaonf_app')).toBe('owns_tables');
    expect(bootCheckFailure(ok, 'gestaonf_app')).toBeNull();
  });
});

describe('F5: papéis recusados e aceitos', () => {
  it('recusa superusuário, dono, membro do dono, BYPASSRLS e papel trocado', async () => {
    const adminRole = decodeURIComponent(new URL(env.url).username);
    await expect(assertRuntimeRole(env.client, adminRole, 'app')).rejects.toThrow('superuser');
    await expect(assertRuntimeRole(connectAs(OWNER), OWNER, 'app')).rejects.toThrow('owns_tables');
    await expect(assertRuntimeRole(connectAs(MEMBER), MEMBER, 'app')).rejects.toThrow('owns_tables');
    await expect(assertRuntimeRole(connectAs(BYPASS), BYPASS, 'app')).rejects.toThrow('bypass_rls');
    await expect(assertRuntimeRole(env.appClient, 'gestaonf_system', 'system')).rejects.toThrow('unexpected_role');
  });
  it('aceita gestaonf_app e gestaonf_system', async () => {
    await expect(assertRuntimeRole(env.appClient, 'gestaonf_app', 'app')).resolves.toBeUndefined();
    await expect(assertRuntimeRole(env.systemClient, 'gestaonf_system', 'system')).resolves.toBeUndefined();
  });
});
