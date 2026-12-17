import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as s from '@gestaonf/database/schema';
import { ServicesService } from '../src/services/services.service.js';
import { appDatabaseOf } from './helpers/crm-test-env.js';
import { asCompany } from './rls/context-kit.js';
import { eq } from 'drizzle-orm';
import { COMPETENCE, createIsolatedDatabase, createWorld, salesService, type TestDb } from './nfse-fixtures.js';

let db: TestDb; let drop: () => Promise<void>;
beforeAll(async () => ({ db, drop } = await createIsolatedDatabase('ibscbs_persist')));
afterAll(async () => drop());

/** O Drizzle embrulha o erro do Postgres: o nome da constraint fica em `cause` (padrão de accountant-xml-schema.test.ts). */
const violates = (constraint: string) => ({ cause: { constraint_name: constraint } });

describe('constraints IBS/CBS', () => {
  it('services: par com origem, formato e origem válida', async () => {
    const world = await createWorld(db);
    const base = () => ({ companyId: world.company, name: `S ${randomUUID()}` });
    await expect(db.insert(s.services).values({ ...base(), operationIndicatorCode: '100301' })).rejects.toMatchObject(violates('services_ibs_cbs_pair_chk'));
    await expect(db.insert(s.services).values({ ...base(), operationIndicatorCode: '10030', ibsCbsClassCode: '000001', ibsCbsSource: 'AUTO' })).rejects.toMatchObject(violates('services_operation_indicator_code_chk'));
    await expect(db.insert(s.services).values({ ...base(), operationIndicatorCode: '100301', ibsCbsClassCode: '000001', ibsCbsSource: 'OUTRO' as never })).rejects.toMatchObject(violates('services_ibs_cbs_source_chk'));
    await expect(db.insert(s.services).values({ ...base(), operationIndicatorCode: '100301', ibsCbsClassCode: '000001', ibsCbsSource: 'MANUAL' })).resolves.toBeDefined();
  });
});

describe('ServicesService IBS/CBS', () => {
  it('criação AUTO, recálculo, MANUAL preservado', async () => {
    const world = await createWorld(db);
    const services = new ServicesService(appDatabaseOf(db));
    const as = <T>(fn: () => Promise<T>) => asCompany(world.company, world.owner, fn);
    const auto = await as(() => services.create(world.company, world.owner, { name: 'Auto', nationalTaxCode: '170101', nbsCode: '110014000' }));
    expect(auto).toMatchObject({ operationIndicatorCode: '100301', ibsCbsClassCode: '000001', ibsCbsSource: 'AUTO', ibsCbsCst: '000' });
    const cleared = await as(() => services.update(world.actor, auto.id, { nationalTaxCode: '010101', nbsCode: '115029000' }, 'test:ibs-cbs'));
    expect(cleared).toMatchObject({ operationIndicatorCode: null, ibsCbsClassCode: null, ibsCbsSource: null, ibsCbsCst: null });
    const manual = await as(() => services.create(world.company, world.owner, { name: 'Manual', nationalTaxCode: '170101', nbsCode: '110014000', operationIndicatorCode: '100301', ibsCbsClassCode: '200052' }));
    expect(manual.ibsCbsSource).toBe('MANUAL');
    expect(manual.ibsCbsCst).toBe('200');
    const kept = await as(() => services.update(world.actor, manual.id, { nbsCode: '115029000' }, 'test:ibs-cbs'));
    expect(kept).toMatchObject({ operationIndicatorCode: '100301', ibsCbsClassCode: '200052', ibsCbsSource: 'MANUAL' });
    expect((await as(() => services.update(world.actor, kept.id, { status: 'INACTIVE' }, 'test:ibs-cbs'))).ibsCbsSource).toBe('MANUAL');
  });
});

describe('cópia da classificação no item da venda (D2)', () => {
  it('rascunho copia do serviço e renova a cada salvamento', async () => {
    const world = await createWorld(db);
    const sales = salesService(db);
    const as = <T>(fn: () => PromiseLike<T>) => asCompany(world.company, world.owner, fn);
    await db.update(s.services).set({ nationalTaxCode: '170101', nbsCode: '110014000', operationIndicatorCode: '100301', ibsCbsClassCode: '000001', ibsCbsSource: 'AUTO' })
      .where(eq(s.services.id, world.service.id));
    const input = {
      customerId: world.customer.id, soldOn: COMPETENCE,
      items: [{ serviceId: world.service.id, quantity: '1.0000', unitPrice: '100.00', discountAmount: '0.00' }],
      installments: [{ paymentMethod: 'PIX' as const, amount: '100.00', dueOn: '2027-12-05' }],
    };
    const draft = await as(() => sales.create(world.actor, randomUUID(), input, 'test:ibs-cbs'));
    const items = () => db.select().from(s.saleItems).where(eq(s.saleItems.saleId, draft.id));
    expect(await items()).toMatchObject([{ operationIndicatorCodeSnapshot: '100301', ibsCbsClassCodeSnapshot: '000001' }]);

    await db.update(s.services).set({ ibsCbsClassCode: '200052', ibsCbsSource: 'MANUAL' }).where(eq(s.services.id, world.service.id));
    await as(() => sales.update(world.actor, draft.id, { ...input, expectedVersion: draft.version }, 'test:ibs-cbs'));
    expect(await items()).toMatchObject([{ operationIndicatorCodeSnapshot: '100301', ibsCbsClassCodeSnapshot: '200052' }]);

    await expect(db.update(s.saleItems).set({ ibsCbsClassCodeSnapshot: null }).where(eq(s.saleItems.saleId, draft.id)))
      .rejects.toMatchObject(violates('sale_items_ibs_cbs_pair_chk'));
  });
});
