import { ForbiddenException } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { violatedConstraint } from '../src/common/validate.js';
import { CompaniesService } from '../src/companies/companies.service.js';
import { createCompanySchema, updateCompanySchema } from '../src/companies/companies.schemas.js';
import type { DatabaseService } from '../src/database/database.module.js';
import { nfsePreviewSchema } from '../src/fiscal/nfse.schemas.js';
import {
  SIMPLES_TOTAL_TAX_MAX, SIMPLES_TOTAL_TAX_MESSAGE, formatSimplesTotalTax, normalizeSimplesTotalTax,
  resolveSimplesTotalTax, simplesTotalTaxPercentSchema,
} from '../src/fiscal/simples-regime.js';
import { adminContextDatabaseOf, seedMember } from './helpers/crm-test-env.js';
import { createIsolatedDatabase, createWorld, type World } from './nfse-fixtures.js';

describe('simplesTotalTaxPercentSchema (Spec Alíquota D15, critério 3)', () => {
  it('a faixa vai até 33', () => {
    expect(SIMPLES_TOTAL_TAX_MAX).toBe(33);
  });
  it('aceita vírgula, ponto e número e normaliza para duas casas', () => {
    const cases: Array<[string | number, string]> = [['6', '6.00'], ['6,5', '6.50'], ['33', '33.00'], ['6.05', '6.05'], [' 12,3 ', '12.30'], [6.5, '6.50'], ['0,01', '0.01'], ['06', '6.00']];
    for (const [raw, expected] of cases) expect(simplesTotalTaxPercentSchema.parse(raw)).toBe(expected);
  });
  it('recusa zero, acima de 33, mais de duas casas e texto, sempre com a M3', () => {
    for (const raw of ['0', '0,00', '33,01', 'abc', '', '-1', '6,555', '100', true]) {
      const result = simplesTotalTaxPercentSchema.safeParse(raw);
      expect(result.success, String(raw)).toBe(false);
      expect(result.error?.issues[0].message).toBe(SIMPLES_TOTAL_TAX_MESSAGE);
    }
    expect(SIMPLES_TOTAL_TAX_MESSAGE).toBe('Informe a alíquota do Simples Nacional com até duas casas decimais, maior que zero e até 33,00%.');
  });
});

describe('normalização, formatação e precedência (D15, D16)', () => {
  it('normalizeSimplesTotalTax devolve null para ausente ou inválido', () => {
    expect(normalizeSimplesTotalTax(undefined)).toBeNull();
    expect(normalizeSimplesTotalTax(null)).toBeNull();
    expect(normalizeSimplesTotalTax('0')).toBeNull();
    expect(normalizeSimplesTotalTax('4.5')).toBe('4.50');
  });
  it('formatSimplesTotalTax usa vírgula e %', () => {
    expect(formatSimplesTotalTax('6.00')).toBe('6,00%');
    expect(formatSimplesTotalTax('12.5')).toBe('12,50%');
  });
  it('resolveSimplesTotalTax: primeiro candidato válido, só para ME/EPP', () => {
    expect(resolveSimplesTotalTax('3', ['7,5', '5.00', '6.00'])).toBe('7.50');
    expect(resolveSimplesTotalTax('3', [undefined, '5.00', '6.00'])).toBe('5.00');
    expect(resolveSimplesTotalTax('3', [undefined, null, '0', '6.00'])).toBe('6.00');
    expect(resolveSimplesTotalTax('3', [undefined, null])).toBeNull();
    for (const option of ['1', '2', '4', null]) expect(resolveSimplesTotalTax(option, ['6.00'])).toBeNull();
  });
});

describe('cadastro da empresa (Spec Alíquota T2)', () => {
  let env: Awaited<ReturnType<typeof createIsolatedDatabase>>;
  let world: World;
  let service: CompaniesService;
  beforeAll(async () => {
    env = await createIsolatedDatabase('company_simples_tax');
    world = await createWorld(env.db);
    service = new CompaniesService(adminContextDatabaseOf(env.db), undefined as never);
  });
  afterAll(async () => { await env?.drop(); });
  const save = (input: unknown) => service.update(world.company, world.owner, updateCompanySchema.parse(input));
  const current = async () => (await service.get(world.company, world.owner)).simplesTotalTaxPercent;

  // Spec Anexo IV D9: a alíquota mora só no controle tributário. A coluna da empresa continua legível (GET) e a tela antiga ainda envia a chave.
  const setColumn = (value: string | null) => env.db.execute(sql`UPDATE companies SET simples_total_tax_percent = ${value}::numeric WHERE id = ${world.company}`);

  it('descarta a chave enviada pela tela antiga e preserva o valor guardado, que o GET continua devolvendo', async () => {
    await setColumn('6.00');
    await save({ simplesNationalOption: '3', simplesTotalTaxPercent: '7,5', phone: '(21) 99999-0000' });
    expect(await current()).toBe('6.00');
    expect((await service.get(world.company, world.owner)).phone).toBeTruthy();
    await save({ simplesTotalTaxPercent: '7,00' }); // só a chave: 200 e nada muda
    expect(await current()).toBe('6.00');
    await save({ simplesTotalTaxPercent: null }); // nem limpa
    expect(await current()).toBe('6.00');
  });
  it('mantém o valor ao trocar de regime (D8, RN8)', async () => {
    await setColumn('6.00');
    await save({ simplesNationalOption: '3' });
    await save({ simplesNationalOption: '2' });
    expect(await current()).toBe('6.00');
    await save({ simplesNationalOption: '3' });
    expect(await current()).toBe('6.00');
  });
  it('recusa fora da faixa com a M3 no campo, no cadastro e na criação', () => {
    for (const schema of [updateCompanySchema, createCompanySchema]) {
      const result = schema.safeParse({ tradeName: 'X', simplesTotalTaxPercent: '0' });
      expect(result.success).toBe(false);
      expect(result.error?.issues[0]).toMatchObject({ path: ['simplesTotalTaxPercent'], message: SIMPLES_TOTAL_TAX_MESSAGE });
    }
  });
  it('exige company.edit (D6)', async () => {
    await setColumn('6.00');
    const member = await seedMember(env.db, { accountId: world.actor.accountId, companyId: world.company }, 'COLLABORATOR', ['company.access']);
    await expect(env.db.transaction((tx) => service.updateInTx(tx, world.company, member, { simplesTotalTaxPercent: '7.00' }, 'tool:teste'))).rejects.toBeInstanceOf(ForbiddenException);
    expect(await current()).toBe('6.00');
  });
  it('o banco recusa 0 e 33,01 mesmo sem passar pela API (CHECK)', async () => {
    for (const value of ['0', '33.01']) {
      const error = await env.db.execute(sql`UPDATE companies SET simples_total_tax_percent = ${value}::numeric WHERE id = ${world.company}`).then(() => null, (e: unknown) => e);
      expect(violatedConstraint(error)).toBe('companies_simples_total_tax_chk');
    }
  });
});

describe('input da prévia e documentação das rotas (D3, D11)', () => {
  it('nfsePreviewSchema usa a mesma regra e corrige o "0"', () => {
    expect(nfsePreviewSchema.safeParse({ simplesTotalTaxPercent: '0' }).success).toBe(false);
    expect(nfsePreviewSchema.safeParse({ simplesTotalTaxPercent: '0.00' }).success).toBe(false);
    expect(nfsePreviewSchema.parse({ simplesTotalTaxPercent: '6,5' }).simplesTotalTaxPercent).toBe('6.50');
    expect(nfsePreviewSchema.parse({}).simplesTotalTaxPercent).toBeUndefined();
  });
  it('os JSON Schemas das rotas continuam geráveis', () => {
    for (const schema of [updateCompanySchema, createCompanySchema, nfsePreviewSchema]) expect(() => z.toJSONSchema(schema, { io: 'input' })).not.toThrow();
  });
});
