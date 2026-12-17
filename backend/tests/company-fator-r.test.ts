import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CompaniesService } from '../src/companies/companies.service.js';
import { updateCompanySchema } from '../src/companies/companies.schemas.js';
import { adminContextDatabaseOf } from './helpers/crm-test-env.js';
import { createIsolatedDatabase, createWorld, type World } from './nfse-fixtures.js';

// Anexo do Fator R no cadastro da empresa (Spec Anexo IV e Fator R, D10): informativo, só ME/EPP.
describe('anexo do Fator R na empresa', () => {
  let env: Awaited<ReturnType<typeof createIsolatedDatabase>>;
  let world: World;
  let service: CompaniesService;
  beforeAll(async () => {
    env = await createIsolatedDatabase('company_fator_r');
    world = await createWorld(env.db);
    service = new CompaniesService(adminContextDatabaseOf(env.db), undefined as never);
  });
  afterAll(async () => { await env?.drop(); });
  const save = (input: unknown) => service.update(world.company, world.owner, updateCompanySchema.parse(input));
  const current = async () => (await service.get(world.company, world.owner)).fatorRAnnex;

  it('ME/EPP grava e devolve o anexo, e null limpa', async () => {
    await save({ simplesNationalOption: '3', fatorRAnnex: 'V' });
    expect(await current()).toBe('V');
    await save({ fatorRAnnex: 'III' });
    expect(await current()).toBe('III');
    await save({ fatorRAnnex: null });
    expect(await current()).toBeNull();
  });
  it('recusa anexo fora de III e V', () => {
    for (const value of ['IV', 'I', '', 3]) expect(updateCompanySchema.safeParse({ fatorRAnnex: value }).success, String(value)).toBe(false);
  });
  it('MEI não guarda o anexo', async () => {
    await save({ simplesNationalOption: '2', fatorRAnnex: 'III' });
    expect(await current()).toBeNull();
  });
  it('ME/EPP com anexo que muda para MEI fica sem anexo', async () => {
    await save({ simplesNationalOption: '3', fatorRAnnex: 'V' });
    expect(await current()).toBe('V');
    await save({ simplesNationalOption: '2' });
    expect(await current()).toBeNull();
  });
  it('um PATCH só com o anexo passa na regra de ao menos um campo', () => {
    expect(updateCompanySchema.safeParse({ fatorRAnnex: 'III' }).success).toBe(true);
  });
});
