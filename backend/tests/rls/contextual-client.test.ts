import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import postgres, { type Sql, type TransactionSql } from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';
import { pgTable, text, unique, uuid } from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
import { contextualClient } from '../../src/database/contextual-client.js';
import { runWithContext, type TenantContext } from '../../src/database/tenant-context.js';
import { createTestDatabase } from '../helpers/crm-test-env.js';
import { expectPgError } from './pg-error.js';

const items = pgTable('proto_items', {
  id: uuid('id').defaultRandom().primaryKey(), companyId: uuid('company_id').notNull(), name: text('name').notNull(),
}, (t) => [unique('proto_items_company_name_uq').on(t.companyId, t.name)]);
const schema = { items };
// Tabela de brinquedo criada pelo dono: os default privileges da 0081 dão os grants ao app; a policy é a de M3.4.
const TOY = [
  `CREATE TABLE proto_items (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), company_id uuid NOT NULL, name text NOT NULL, CONSTRAINT proto_items_company_name_uq UNIQUE (company_id, name))`,
  `ALTER TABLE proto_items ENABLE ROW LEVEL SECURITY`,
  `ALTER TABLE proto_items FORCE ROW LEVEL SECURITY`,
  `CREATE POLICY proto_items_app ON proto_items FOR ALL TO gestaonf_app USING (company_id = ANY ((SELECT public.app_company_ids())::uuid[])) WITH CHECK (company_id = ANY ((SELECT public.app_company_ids())::uuid[]))`,
];

let env: Awaited<ReturnType<typeof createTestDatabase>>;
let raw: Sql;
let db: ReturnType<typeof drizzle<typeof schema>>;
const A = randomUUID(), B = randomUUID();
const ctx = (company: string): TenantContext => ({ kind: 'job', userId: null, companyIds: [company] });

beforeAll(async () => {
  env = await createTestDatabase('rls_proto');
  await env.migrate();
  for (const statement of TOY) await env.client.unsafe(statement);
  await env.client.unsafe(`INSERT INTO proto_items (company_id, name) VALUES ('${A}', 'a1'), ('${A}', 'a2'), ('${B}', 'b1')`);
  raw = postgres(env.appUrl, { max: 4, onnotice: () => {} });
  db = drizzle(contextualClient(raw), { schema });
});
afterAll(async () => { await raw?.end(); await env?.drop(); });

describe('C1: contexto aplicado em todas as APIs do Drizzle em uso', () => {
  it('select sem filtro só vê a empresa do contexto', async () => {
    const rows = await runWithContext(ctx(A), () => db.select().from(items));
    expect(rows.map((row) => row.name).sort()).toEqual(['a1', 'a2']);
  });
  it('insert returning na empresa do contexto; em outra empresa dá 42501', async () => {
    const [row] = await runWithContext(ctx(A), () => db.insert(items).values({ companyId: A, name: 'a3' }).returning());
    expect(row.companyId).toBe(A);
    await runWithContext(ctx(A), () => expectPgError(db.insert(items).values({ companyId: B, name: 'x' }), '42501', 'proto_items'));
  });
  it('update e delete em outra empresa afetam 0 linhas', async () => {
    const updated = await runWithContext(ctx(A), () => db.update(items).set({ name: 'hack' }).where(sql`${items.companyId} = ${B}`).returning());
    const deleted = await runWithContext(ctx(A), () => db.delete(items).where(sql`${items.companyId} = ${B}`).returning());
    expect([updated.length, deleted.length]).toEqual([0, 0]);
  });
  it('execute, query, prepare e for update skip locked', async () => {
    const [count] = await runWithContext(ctx(B), () => db.execute<{ n: number }>(sql`select count(*)::int as n from proto_items`));
    expect(count.n).toBe(1);
    expect((await runWithContext(ctx(B), () => db.query.items.findMany())).map((row) => row.name)).toEqual(['b1']);
    const prepared = db.select().from(items).prepare('proto_list');
    expect((await runWithContext(ctx(B), () => prepared.execute())).map((row) => row.name)).toEqual(['b1']);
    expect((await runWithContext(ctx(A), () => prepared.execute())).every((row) => row.companyId === A)).toBe(true);
    const locked = await runWithContext(ctx(B), () => db.transaction((tx) => tx.select().from(items).for('update', { skipLocked: true })));
    expect(locked.map((row) => row.name)).toEqual(['b1']);
  });
  it('transação e savepoint herdam o contexto; advisory lock funciona', async () => {
    const seen = await runWithContext(ctx(A), () => db.transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(4242)`);
      return tx.transaction(async (inner) => (await inner.execute<{ ids: string }>(sql`select current_setting('app.company_ids') as ids`))[0].ids);
    }));
    expect(seen).toBe(`{${A}}`);
  });
  it('isolationLevel e accessMode com contexto: valem os pedidos e só a própria empresa aparece', async () => {
    const seen = await runWithContext(ctx(A), () => db.transaction(async (tx) => {
      const [setting] = await tx.execute<{ iso: string; ro: string }>(sql`select current_setting('transaction_isolation') as iso, current_setting('transaction_read_only') as ro`);
      const rows = await tx.select().from(items);
      return { ...setting, companies: [...new Set(rows.map((row) => row.companyId))] };
    }, { isolationLevel: 'repeatable read', accessMode: 'read only' }));
    expect(seen).toEqual({ iso: 'repeatable read', ro: 'on', companies: [A] });
  });
  it('builder devolvido sem await num contexto aninhado usa só o contexto de dentro', async () => {
    const both: TenantContext = { kind: 'job', userId: null, companyIds: [A, B] };
    const rows = await runWithContext(both, async () => runWithContext(ctx(A), () => db.select().from(items)));
    expect([...new Set(rows.map((row) => row.companyId))]).toEqual([A]);
  });
  it('C5: erro dentro da transação faz rollback e preserva o SQLSTATE', async () => {
    await runWithContext(ctx(A), () => expectPgError(db.transaction(async (tx) => {
      await tx.insert(items).values({ companyId: A, name: 'temp' });
      await tx.insert(items).values({ companyId: A, name: 'a1' });
    }), '23505'));
    const [row] = await env.client.unsafe(`select count(*)::int as n from proto_items where name = 'temp'`);
    expect(row.n).toBe(0);
  });
  it('sem contexto: rls_context_missing; contexto só de usuário: rls_company_context_missing', async () => {
    await expectPgError(db.select().from(items), '42501', 'rls_context_missing');
    await runWithContext({ kind: 'user', userId: randomUUID(), companyIds: [] }, () =>
      expectPgError(db.select().from(items), '42501', 'rls_company_context_missing'));
  });
  it('pool de 1 conexão não vaza contexto entre usos', async () => {
    const single = postgres(env.appUrl, { max: 1, onnotice: () => {} });
    try {
      const one = drizzle(contextualClient(single), { schema });
      expect((await runWithContext(ctx(A), () => one.select().from(items))).length).toBeGreaterThan(0);
      await expectPgError(one.select().from(items), '42501', 'rls_context_missing');
    } finally { await single.end(); }
  });
  it('100 unidades simultâneas com empresas alternadas não se misturam', async () => {
    const results = await Promise.all(Array.from({ length: 100 }, (_, index) => {
      const company = index % 2 ? A : B;
      return runWithContext(ctx(company), async () => {
        await new Promise((resolve) => setTimeout(resolve, Math.random() * 5));
        const rows = await db.select({ companyId: items.companyId }).from(items);
        return rows.length > 0 && rows.every((row) => row.companyId === company);
      });
    }));
    expect(results.every(Boolean)).toBe(true);
  });
});

describe('C2 e C3', () => {
  it('C2: sem contexto, o Proxy repassa a consulta como hoje', async () => {
    const [row] = await db.execute<{ one: number }>(sql`select 1 as one`);
    expect(row.one).toBe(1);
  });
  it('C3: o Drizzle só usa begin e unsafe do cliente raiz', async () => {
    const spyOn = (client: Sql, used: Set<string>) => new Proxy(client, { get(target, property, receiver) {
      const value = Reflect.get(target, property, receiver);
      if (typeof value === 'function' && typeof property === 'string') used.add(property);
      return value;
    } });
    // `used`: o que o Drizzle chama no cliente que recebe (o Proxy de contexto). `delegated`: o que o Proxy delega ao cliente raiz.
    const used = new Set<string>(), delegated = new Set<string>();
    const spyDb = drizzle(spyOn(contextualClient(spyOn(raw, delegated)), used), { schema });
    await runWithContext(ctx(A), async () => {
      await spyDb.select().from(items);
      await spyDb.execute(sql`select 1`);
      await spyDb.query.items.findMany();
      await spyDb.transaction((tx) => tx.select().from(items));
    });
    console.log(JSON.stringify({ event: 'rls_c3_used', used: [...used].sort(), delegated: [...delegated].sort() }));
    expect([...used].sort()).toEqual(['begin', 'unsafe']);
    expect([...delegated].sort()).toEqual(['begin']); // com contexto, tudo vira transação: o raiz só vê `begin`
    await spyDb.execute(sql`select 1`); // sem contexto: repassa `unsafe`
    expect([...delegated].sort()).toEqual(['begin', 'unsafe']);
  });
  it('C3: com contexto, template tag na raiz do cliente falha alto', () => {
    const client = contextualClient(raw);
    expect(() => runWithContext(ctx(A), () => client`select 1`)).toThrow('rls_unsupported_client_api');
  });
  it('C5: fn que lança dentro de transação com contexto: erro original, rollback e nenhuma unhandledRejection', async () => {
    const unhandled: unknown[] = [];
    const listener = (reason: unknown) => { unhandled.push(reason); };
    process.on('unhandledRejection', listener);
    try {
      class Boom extends Error {}
      const boom = new Boom('boom');
      // lança antes de qualquer consulta, no meio, e em transação avulsa via unsafe
      const first = await runWithContext(ctx(A), () => db.transaction(async () => { throw boom; })).then(() => null, (failure: unknown) => failure);
      const second = await runWithContext(ctx(A), () => db.transaction(async (tx) => { await tx.insert(items).values({ companyId: A, name: 'boom-tmp' }); throw boom; })).then(() => null, (failure: unknown) => failure);
      const wrapped = contextualClient(raw);
      const third = await runWithContext(ctx(A), () => wrapped.begin(async (tx) => { await tx.unsafe('select 1'); throw boom; })).then(() => null, (failure: unknown) => failure);
      // A rejeição de uma consulta enfileirada sem await (como o SET LOCAL de inContext), com fn lançando depois dela: o handler da transação a absorve.
      const fourth = await raw.begin(async (tx) => { tx.unsafe('select 1/0').execute(); await new Promise((resolve) => setTimeout(resolve, 50)); throw boom; }).then(() => null, (failure: unknown) => failure);
      await new Promise((resolve) => setTimeout(resolve, 200)); // deixa uma rejeição solta chegar ao evento
      expect([first, second, third, fourth]).toEqual([boom, boom, boom, boom]);
      expect(unhandled).toEqual([]);
      const [row] = await env.client.unsafe(`select count(*)::int as n from proto_items where name = 'boom-tmp'`);
      expect(row.n).toBe(0);
    } finally { process.off('unhandledRejection', listener); }
  });
  it('begin em forma de array com contexto grava todas as consultas', async () => {
    await runWithContext(ctx(A), () => contextualClient(raw).begin((tx) => [
      tx.unsafe(`insert into proto_items (company_id, name) values ('${A}', 'arr1')`),
      tx.unsafe(`insert into proto_items (company_id, name) values ('${A}', 'arr2')`),
    ]));
    const [row] = await env.client.unsafe(`select count(*)::int as n from proto_items where name in ('arr1', 'arr2')`);
    expect(row.n).toBe(2);
  });
  it('C5: se o SET LOCAL falha, o erro dele prevalece e nada de fn é efetivado', async () => {
    type TxFn = (tx: TransactionSql) => unknown;
    // Cliente falso: troca o comando de contexto por uma consulta que falha (22012) antes das consultas de fn.
    const swap = (tx: TransactionSql) => new Proxy(tx, { get(target, property, receiver) {
      if (property === 'unsafe') return (query: string, ...rest: unknown[]) => (target.unsafe as (...args: unknown[]) => unknown)(query.startsWith('set local app.context') ? 'select 1/0' : query, ...rest);
      const value = Reflect.get(target, property, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    } });
    const fake = { begin: (...args: [TxFn] | [string, TxFn]) => (args.length === 2 ? raw.begin(args[0], (tx) => args[1](swap(tx))) : raw.begin((tx) => args[0](swap(tx)))) } as unknown as Sql;
    const insert = (tx: TransactionSql) => tx.unsafe(`insert into proto_items (company_id, name) values ('${A}', 'set-fail')`);
    const client = contextualClient(fake);
    await runWithContext(ctx(A), () => expectPgError(client.begin(async (tx) => { await insert(tx); }) as Promise<unknown>, '22012'));
    await runWithContext(ctx(A), () => expectPgError(client.begin(async (tx) => { await insert(tx); throw new Error('de fn'); }) as Promise<unknown>, '22012'));
    await runWithContext(ctx(A), () => expectPgError(client.begin('isolation level repeatable read', async (tx) => { await insert(tx); }) as Promise<unknown>, '22012'));
    const [row] = await env.client.unsafe(`select count(*)::int as n from proto_items where name = 'set-fail'`);
    expect(row.n).toBe(0);
  });
  it('C3: versões validadas (trocar de versão exige refazer a matriz)', () => {
    const version = (name: string) => JSON.parse(readFileSync(fileURLToPath(new URL(`../../../node_modules/${name}/package.json`, import.meta.url)), 'utf8')).version;
    expect(version('drizzle-orm')).toBe('0.45.3');
    expect(version('postgres')).toBe('3.4.9');
  });
});
