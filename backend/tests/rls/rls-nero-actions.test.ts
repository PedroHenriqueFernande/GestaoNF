// backend/tests/rls/rls-nero-actions.test.ts
import * as s from '@gestaonf/database/schema';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { tenantContextOf } from '../../src/assistant/execution-context.js';
import { DatabaseService } from '../../src/database/database.module.js';
import { runWithContext } from '../../src/database/tenant-context.js';
import { AUTH_TEST_SECRET } from '../helpers/auth-test-kit.js';
import { setupNeroCrm, type CrmFixture } from '../nero-crm-fixture.js';
import { expectPgError } from './pg-error.js';

let fx: CrmFixture;
beforeAll(async () => { vi.stubEnv('JWT_SECRET', AUTH_TEST_SECRET); fx = await setupNeroCrm('rls_nero_actions'); });
afterAll(async () => { await fx?.close(); vi.unstubAllEnvs(); });

describe('R17: propose e confirm sob o contexto da execução', () => {
  it('criar_cliente: o ensaio e a confirmação gravam na empresa da execução', async () => {
    const ctx = await fx.neroContext();
    const { actions } = fx.nero();
    const proposed = await actions.propose(ctx, [{ tool: 'criar_cliente', args: { name: 'Cliente RLS' } }]);
    if (!proposed.ok) throw new Error(`proposta recusada: ${JSON.stringify(proposed.cause)}`);
    expect(await actions.confirm(proposed.actionId, ctx)).toMatchObject({ status: 'EXECUTED' });
    const rows = await fx.db.select({ companyId: s.customers.companyId }).from(s.customers).where(eq(s.customers.name, 'Cliente RLS'));
    expect(rows).toEqual([{ companyId: fx.seed.companyId }]);
  });

  it('alterar_cliente com id de outra empresa: recusado e nada muda', async () => {
    const companyB = await fx.secondCompany();
    const [foreign] = await fx.db.insert(s.customers).values({ companyId: companyB, name: 'Cliente de B' }).returning();
    const ctx = await fx.neroContext();
    const result = await fx.nero().actions.propose(ctx, [{ tool: 'alterar_cliente', args: { id: foreign.id, alteracoes: { email: 'invasor@example.test' } } }]);
    expect(result.ok).toBe(false);
    const [after] = await fx.db.select({ email: s.customers.email }).from(s.customers).where(eq(s.customers.id, foreign.id));
    expect(after.email).toBeNull();
  });

  it('T-E3: sob o contexto da execução, o banco recusa gravar em outra empresa', async () => {
    const companyB = await fx.secondCompany('Terceira empresa');
    const ctx = await fx.neroContext();
    const db = fx.app.get(DatabaseService).db;
    // `.execute()` dentro do callback: a consulta precisa começar sob o contexto.
    await expectPgError(runWithContext(tenantContextOf(ctx), () => db.insert(s.customers).values({ companyId: companyB, name: 'Escrita cruzada' }).execute()), '42501');
  });
});

describe('T-E2: leituras do Nero', () => {
  it('buscar_clientes conta só a empresa da execução, chamada direto pela ferramenta', async () => {
    const companyB = await fx.secondCompany('Empresa da busca');
    await fx.db.insert(s.customers).values([{ companyId: companyB, name: 'Só em B' }, { companyId: fx.seed.companyId, name: 'Só em A' }]);
    const ctx = await fx.neroContext();
    const expected = (await fx.db.select({ id: s.customers.id }).from(s.customers).where(eq(s.customers.companyId, fx.seed.companyId))).length;
    const result = await fx.nero().read(ctx, 'buscar_clientes')({ busca: null, situacao: 'TODOS' });
    expect(result.output.total).toBe(expected);
  });
  it('"TODAS": a mesma ferramenta, empresa por empresa (como o orquestrador), vê só a empresa de cada chamada', async () => {
    const companyB = await fx.secondCompany('Empresa do TODAS');
    await fx.db.insert(s.customers).values({ companyId: companyB, name: 'Cliente do TODAS' });
    for (const companyId of [fx.seed.companyId, companyB]) {
      const ctx = await fx.neroContext({ companyId });
      const expected = (await fx.db.select({ id: s.customers.id }).from(s.customers).where(eq(s.customers.companyId, companyId))).length;
      const result = await fx.nero().read(ctx, 'buscar_clientes')({ busca: null, situacao: 'TODOS' });
      expect(result.output.total, companyId).toBe(expected);
    }
  });
});
