import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as s from '@gestaonf/database/schema';
import { backfillIbsCbs } from '../src/services/ibs-cbs-backfill.js';
import { roleClientsOf } from './helpers/crm-test-env.js';
import { createIsolatedDatabase, createWorld, type TestDb } from './nfse-fixtures.js';

let db: TestDb; let drop: () => Promise<void>;
beforeAll(async () => ({ db, drop } = await createIsolatedDatabase('ibscbs_backfill')));
afterAll(async () => drop());

describe('backfill IBS/CBS (Spec §6.4)', () => {
  it('simulação não grava; --apply preenche só o serviço de combinação única; repetir não faz nada', async () => {
    const world = await createWorld(db);
    const system = roleClientsOf(db).systemClient;
    const seed = async (values: Partial<typeof s.services.$inferInsert>) => {
      const [row] = await db.insert(s.services).values({ companyId: world.company, name: `S ${randomUUID()}`, ...values }).returning({ id: s.services.id });
      return row.id;
    };
    const a = await seed({ nationalTaxCode: '170101', nbsCode: '110014000' });
    const b = await seed({ nationalTaxCode: '010101', nbsCode: '115029000' });
    const c = await seed({ nationalTaxCode: '170101', nbsCode: '110014000', operationIndicatorCode: '100301', ibsCbsClassCode: '200052', ibsCbsSource: 'MANUAL' });
    const mine = (result: Awaited<ReturnType<typeof backfillIbsCbs>>) => result.byCompany.find(item => item.companyId === world.company);
    const row = async (id: string) => (await db.select().from(s.services).where(eq(s.services.id, id)))[0];

    const simulation = await backfillIbsCbs(system, { apply: false });
    expect(mine(simulation)).toEqual({ companyId: world.company, filled: 1, pending: 3 }); // B mais os dois serviços de createWorld (sem NBS)
    expect(await row(a)).toMatchObject({ operationIndicatorCode: null, ibsCbsClassCode: null, ibsCbsSource: null });

    const applied = await backfillIbsCbs(system, { apply: true });
    expect(mine(applied)).toEqual({ companyId: world.company, filled: 1, pending: 3 });
    expect(await row(a)).toMatchObject({ operationIndicatorCode: '100301', ibsCbsClassCode: '000001', ibsCbsSource: 'AUTO' });
    expect(await row(b)).toMatchObject({ operationIndicatorCode: null, ibsCbsClassCode: null, ibsCbsSource: null });
    expect(await row(c)).toMatchObject({ operationIndicatorCode: '100301', ibsCbsClassCode: '200052', ibsCbsSource: 'MANUAL' });

    const again = await backfillIbsCbs(system, { apply: true });
    expect(again.filled).toBe(0);
    expect(mine(again)).toEqual({ companyId: world.company, filled: 0, pending: 3 });
  });
});
