import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { accessUntil, autoCancelAt, cancelEndsAt, startOfDaySP } from '../src/billing/billing-calendar.js';
import { companyAccess, type PlanSnapshot } from '../src/billing/billing-standing.js';
import { companyOperational, companyReadable, userHasOperationalCompany } from '../src/accounts/account-policy.js';
import { runWithContext } from '../src/database/tenant-context.js';
import { adminContextDatabaseOf, createTestDatabase, seedCompany } from './helpers/crm-test-env.js';

// Fitness function da regra única de acesso (Spec Planos 11.1 e 17). PERMANENTE (Q1).
const D = '2027-01-10';
const at = (date: string, time = '12:00') => {
  const [h, m] = time.split(':').map(Number);
  return new Date(startOfDaySP(date).getTime() + (h * 60 + m) * 60_000);
};
const base: PlanSnapshot = { state: 'ACTIVE', debitMode: 'MANUAL', paidThroughDate: D, currentDueDate: D, accessUntil: accessUntil(D), endsAt: null, cancelRequestedAt: null };
const scenarios: Array<[string, PlanSnapshot[]]> = [
  ['em dia', [base]],
  ['perdoado em D2', [{ ...base, currentDueDate: '2027-02-10', endsAt: autoCancelAt('2027-02-10') }]],
  ['estornado após perdão (RN-28)', [{ ...base, paidThroughDate: '2027-02-10', currentDueDate: '2027-02-10', accessUntil: accessUntil('2027-02-10'), endsAt: autoCancelAt('2027-02-10') }]],
  ['cancelamento pedido em dia', [{ ...base, cancelRequestedAt: at('2027-01-05'), endsAt: cancelEndsAt(D) }]],
  ['cancelamento pedido em atraso', [{ ...base, cancelRequestedAt: at('2027-01-12'), endsAt: at('2027-01-12') }]],
  ['liberado', [{ ...base, state: 'EXEMPT' }]],
  ['cancelado com reativação pendente', [{ ...base, state: 'CANCELED' }, { ...base, state: 'PENDING' }]],
  ['cancelado com reativação expirada', [{ ...base, state: 'CANCELED' }, { ...base, state: 'EXPIRED' }]],
];
const instants = ['2027-01-06', '2027-01-07', '2027-01-10', '2027-01-11', '2027-01-15', '2027-01-16', '2027-02-12', '2027-02-16', '2027-03-01']
  .flatMap(date => [at(date, '00:00'), at(date, '12:00'), at(date, '23:59')]);

let env: Awaited<ReturnType<typeof createTestDatabase>>;
let seed: Awaited<ReturnType<typeof seedCompany>>;
beforeAll(async () => { env = await createTestDatabase('billing_equiv'); await env.migrate(); seed = await seedCompany(env.db, 'Equivalência'); });
afterAll(async () => { await env?.drop(); });

async function replacePlans(plans: PlanSnapshot[]) {
  await env.client.unsafe(`ALTER TABLE billing_plan_events DISABLE TRIGGER billing_plan_events_immutable_trg`);
  await env.db.execute(sql`DELETE FROM billing_plan_events WHERE plan_id IN (SELECT id FROM company_plans WHERE company_id = ${seed.companyId})`);
  await env.client.unsafe(`ALTER TABLE billing_plan_events ENABLE TRIGGER billing_plan_events_immutable_trg`);
  await env.db.execute(sql`DELETE FROM company_plans WHERE company_id = ${seed.companyId}`);
  for (const plan of plans) {
    const active = plan.state === 'ACTIVE';
    await env.db.execute(sql`INSERT INTO company_plans (account_id, company_id, tax_id, tax_id_exception, state, debit_mode, anchor_day, paid_through_date, current_due_date,
      access_until, ends_at, cancel_requested_at, canceled_at, created_by_user_id)
      VALUES (${seed.accountId}, ${seed.companyId}, '11222333000181', true, ${plan.state}, ${plan.debitMode}, ${active ? 10 : null},
        ${active ? plan.paidThroughDate : null}, ${active ? plan.currentDueDate : null}, ${active ? plan.accessUntil!.toISOString() : null},
        ${plan.endsAt?.toISOString() ?? null}, ${plan.cancelRequestedAt?.toISOString() ?? null}, ${plan.state === 'CANCELED' ? sql`now()` : sql`NULL`}, ${seed.ownerId})`);
  }
}

describe('equivalência: companyReadable/companyOperational × companyAccess (Spec Planos 11.1)', () => {
  it.each(scenarios)('%s', async (_name, plans) => {
    await replacePlans(plans);
    for (const instant of instants) {
      const [row] = await env.db.execute<{ readable: boolean; operational: boolean }>(sql`SELECT ${companyReadable(sql`${seed.companyId}::uuid`)} AS readable,
        ${companyOperational(sql`${seed.companyId}::uuid`, sql`${instant.toISOString()}::timestamptz`)} AS operational`);
      const expected = companyAccess(plans, instant);
      expect({ instant: instant.toISOString(), readable: row.readable, operational: row.operational })
        .toEqual({ instant: instant.toISOString(), readable: expected !== null, operational: expected === 'OPERATIONAL' });
    }
  });
});

/**
 * Spec Planos 11.2 e 11.6 (E19): `app_user_has_operational_company` (DEFINER, 0084) espelha companyOperational. Roda com o contexto completo
 * (usuário e empresa), como o resolvedor, e confere a matriz de datas inteira contra a regra única.
 */
describe('equivalência: app_user_has_operational_company × companyOperational (Spec Planos 11.2, E19)', () => {
  const inContext = <T>(work: () => PromiseLike<T>) => runWithContext({ kind: 'user', userId: seed.ownerId, companyIds: [seed.companyId] }, work);

  it.each(scenarios)('%s', async (_name, plans) => {
    await replacePlans(plans);
    const { db } = adminContextDatabaseOf(env.db);
    for (const instant of instants) {
      const [row] = await inContext(() => db.execute<{ definer: boolean; operational: boolean }>(sql`SELECT
        public.app_user_has_operational_company(${seed.ownerId}::uuid, ${instant.toISOString()}::timestamptz) AS definer,
        ${companyOperational(sql`${seed.companyId}::uuid`, sql`${instant.toISOString()}::timestamptz`)} AS operational`));
      expect({ instant: instant.toISOString(), definer: row.definer }).toEqual({ instant: instant.toISOString(), definer: row.operational });
    }
  });

  it('o helper do resolvedor (agora) concorda com companyOperational e a função recusa chamada sem contexto', async () => {
    await replacePlans([{ ...base, accessUntil: new Date(Date.now() + 86_400_000) }]);
    const { db } = adminContextDatabaseOf(env.db);
    const [row] = await inContext(() => db.execute<{ helper: boolean; operational: boolean }>(sql`SELECT ${userHasOperationalCompany(seed.ownerId)} AS helper,
      ${companyOperational(sql`${seed.companyId}::uuid`)} AS operational`));
    expect(row).toEqual({ helper: true, operational: true });
    await expect(env.db.execute(sql`SELECT ${userHasOperationalCompany(seed.ownerId)}`)).rejects.toThrow();
  });
});
