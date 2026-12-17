import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import * as s from '@gestaonf/database/schema';
import type { ExecutionContext } from '../src/assistant/execution-context.js';
import { createServiceOperation, updateServiceOperation } from '../src/assistant/tools/service-operations.js';
import { ServicesService } from '../src/services/services.service.js';
import { createNeroContext } from './helpers/nero-test-kit.js';
import { appDatabaseOf } from './helpers/crm-test-env.js';
import { createIsolatedDatabase, createWorld, type TestDb, type World } from './nfse-fixtures.js';
import { asCompany } from './rls/context-kit.js';

const PAIR_MESSAGE = 'Informe o código indicador da operação e a classificação do IBS/CBS juntos.';
const PENDING = 'A classificação do IBS/CBS deste serviço ficou pendente. Complete na aba Fiscal do serviço.';
let db: TestDb; let drop: () => Promise<void>;
let world: World; let ctx: ExecutionContext;
let create: ReturnType<typeof createServiceOperation>; let update: ReturnType<typeof updateServiceOperation>;
beforeAll(async () => {
  ({ db, drop } = await createIsolatedDatabase('nero_service_ibscbs'));
  world = await createWorld(db);
  ctx = await createNeroContext(db, { userId: world.owner, companyId: world.company, companyName: 'Empresa Teste' });
  create = createServiceOperation(new ServicesService(appDb()));
  update = updateServiceOperation(new ServicesService(appDb()));
});
afterAll(async () => drop());

const appDb = () => appDatabaseOf(db);
const options = { idempotencyKey: 'k', dryRun: false };
const runCreate = (raw: unknown) => asCompany(world.company, world.owner, () => appDb().db.transaction(tx => create.execute(tx, ctx, create.schema.parse(raw), options)));
const runUpdate = (raw: unknown) => asCompany(world.company, world.owner, () => appDb().db.transaction(tx => update.execute(tx, ctx, update.schema.parse(raw), options)));
const saved = async (id: string) => (await db.select().from(s.services).where(eq(s.services.id, id)))[0];
let counter = 0;
const name = () => `Serviço Nero ${++counter}`;

describe('Nero cria serviço com classificação do IBS/CBS (Spec 12)', () => {
  it('combinação única: preenche AUTO e não avisa pendência', async () => {
    const result = await runCreate({ name: name(), nationalTaxCode: '170101', nbsCode: '110014000' });
    expect(await saved(result.entityId!)).toMatchObject({ operationIndicatorCode: '100301', ibsCbsClassCode: '000001', ibsCbsSource: 'AUTO' });
    expect(result.summary).not.toContain('pendente');
  });

  it('várias combinações: fica pendente e o resumo avisa', async () => {
    const result = await runCreate({ name: name(), nationalTaxCode: '010101', nbsCode: '115029000' });
    expect(await saved(result.entityId!)).toMatchObject({ operationIndicatorCode: null, ibsCbsSource: null });
    expect(result.summary?.endsWith(PENDING)).toBe(true);
  });

  it('com o par informado: grava MANUAL, mostra os códigos e não avisa', async () => {
    const result = await runCreate({ name: name(), nationalTaxCode: '010101', nbsCode: '115029000', operationIndicatorCode: '100301', ibsCbsClassCode: '200043' });
    expect(await saved(result.entityId!)).toMatchObject({ operationIndicatorCode: '100301', ibsCbsClassCode: '200043', ibsCbsSource: 'MANUAL' });
    expect(result.summary).toContain('100301');
    expect(result.summary).toContain('200043');
    expect(result.summary).not.toContain('pendente');
  });

  it('par incompleto é recusado pelo esquema, com a mensagem do par', () => {
    const outcome = create.schema.safeParse({ name: name(), nationalTaxCode: '010101', nbsCode: '115029000', operationIndicatorCode: '100301' });
    expect(outcome.success).toBe(false);
    expect(JSON.stringify(outcome.error?.issues)).toContain(PAIR_MESSAGE);
  });

  it('as instruções ao modelo descrevem os dois campos', () => {
    expect(create.description).toContain('operationIndicatorCode');
    expect(create.description).toContain('ibsCbsClassCode');
    expect(update.description).toContain('ibsCbsClassCode');
  });
});

describe('Nero altera serviço', () => {
  it('trocar a NBS de um AUTO para combinação múltipla avisa a pendência', async () => {
    const created = await runCreate({ name: name(), nationalTaxCode: '170101', nbsCode: '110014000' });
    const result = await runUpdate({ id: created.entityId, alteracoes: { nationalTaxCode: '010101', nbsCode: '115029000' } });
    expect(await saved(created.entityId!)).toMatchObject({ operationIndicatorCode: null });
    expect(result.summary?.endsWith(PENDING)).toBe(true);
  });

  it('alterar só o nome de um serviço classificado não avisa', async () => {
    const created = await runCreate({ name: name(), nationalTaxCode: '170101', nbsCode: '110014000' });
    const result = await runUpdate({ id: created.entityId, alteracoes: { description: 'Nova descrição' } });
    expect(result.summary).not.toContain('pendente');
  });
});
