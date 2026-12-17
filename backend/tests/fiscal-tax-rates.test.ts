import { adminContextDatabaseOf } from './helpers/crm-test-env.js';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as s from '@gestaonf/database/schema';
import type { DatabaseService } from '../src/database/database.module.js';
import { addTaxRevisionSchema, createTaxProfileSchema } from '../src/fiscal/fiscal.schemas.js';
import { SIMPLES_TOTAL_TAX_MESSAGE } from '../src/fiscal/simples-regime.js';
import { FiscalService } from '../src/fiscal/fiscal.service.js';
import { COMPETENCE, createIsolatedDatabase, createWorld, setMeEpp, type World } from './nfse-fixtures.js';

const REMOVED = ['pisRatePercent', 'cofinsRatePercent', 'csllRatePercent', 'irRatePercent'] as const;
const revision = { effectiveFrom: '2026-01-01', issRatePercent: '2.0000', inssRatePercent: null, issWithholdingSuggestion: null, notes: null };
const profile = { name: 'Regra da empresa', scope: 'COMPANY', serviceId: null, municipalityIbgeCode: null, isDefault: true, revision };

let env: Awaited<ReturnType<typeof createIsolatedDatabase>>;
let world: World;
beforeAll(async () => { env = await createIsolatedDatabase('fiscal_tax_rates'); world = await createWorld(env.db); });
afterAll(async () => { await env?.drop(); });

describe('Controle de tributação: schemas (Spec Alíquota D10, D19, RN11)', () => {
  it('aceitam ISS, INSS, retenção do ISS e observações', () => {
    expect(createTaxProfileSchema.safeParse(profile).success).toBe(true);
    expect(addTaxRevisionSchema.safeParse({ ...revision, expectedVersion: 1 }).success).toBe(true);
  });
  it('recusam cada campo removido', () => {
    for (const key of REMOVED) {
      expect(createTaxProfileSchema.safeParse({ ...profile, revision: { ...revision, [key]: '0.6500' } }).success, key).toBe(false);
      expect(addTaxRevisionSchema.safeParse({ ...revision, expectedVersion: 1, [key]: null }).success, key).toBe(false);
    }
  });
  it('o INSS (%) do controle vai de 0 a 11, com a mensagem da RN5a', () => {
    const inss = (inssRatePercent: string) => addTaxRevisionSchema.safeParse({ ...revision, inssRatePercent, expectedVersion: 1 });
    for (const accepted of ['0', '11', '11.0000', '3.5']) expect(inss(accepted).success, accepted).toBe(true);
    for (const refused of ['11.0001', '12', '15.0000', '100']) {
      const result = inss(refused);
      expect(result.success, refused).toBe(false);
      expect(result.error?.issues[0]).toMatchObject({ path: ['inssRatePercent'], message: 'O percentual de INSS vai de 0 a 11.' });
    }
    expect(createTaxProfileSchema.safeParse({ ...profile, revision: { ...revision, inssRatePercent: '11.0001' } }).success).toBe(false);
  });
  it('exigem ao menos ISS, INSS ou retenção', () => {
    const empty = { ...revision, issRatePercent: null, expectedVersion: 1 };
    expect(addTaxRevisionSchema.safeParse({ ...empty, notes: 'só observação' }).success).toBe(false);
    expect(addTaxRevisionSchema.safeParse({ ...empty, inssRatePercent: '11.0000' }).success).toBe(true);
    expect(addTaxRevisionSchema.safeParse({ ...empty, issWithholdingSuggestion: false }).success).toBe(true);
  });
});

describe('Controle de tributação: snapshot da venda (D20)', () => {
  it('resolveTax grava só profileId, profileName, effectiveFrom, ISS, INSS e retenção', async () => {
    const fiscal = new FiscalService(adminContextDatabaseOf(env.db));
    const created = await fiscal.createTaxProfile(world.company, world.owner, createTaxProfileSchema.parse(profile));
    for (const key of REMOVED) expect(created.revisions[0], key).not.toHaveProperty(key);
    const resolved = await fiscal.resolveTax(world.company, world.service.id, COMPETENCE, null);
    expect(resolved?.snapshot).toEqual({ profileId: created.id, profileName: 'Regra da empresa', effectiveFrom: '2026-01-01',
      issRatePercent: '2.0000', inssRatePercent: null, issWithholdingSuggestion: null });
  });
});

describe('Controle de tributação: alíquota do Simples (Spec Anexo IV D9, 6, 7)', () => {
  const onlySimples = { ...revision, issRatePercent: null };
  const messages = (result: { success: boolean; error?: { issues: Array<{ message: string }> } }) => result.error?.issues.map(issue => issue.message) ?? [];

  it('uma revisão só com a alíquota do Simples é aceita e normalizada para 2 casas', () => {
    const parsed = addTaxRevisionSchema.safeParse({ ...onlySimples, simplesTotalTaxPercent: '8,5', expectedVersion: 1 });
    expect(parsed.success).toBe(true);
    expect(parsed.data?.simplesTotalTaxPercent).toBe('8.50');
  });
  it('0 e 33,01 são recusados com a mensagem da empresa; null e a ausência da chave são aceitos', () => {
    for (const value of ['0', '33,01', '1,234']) expect(messages(addTaxRevisionSchema.safeParse({ ...revision, simplesTotalTaxPercent: value, expectedVersion: 1 }))).toContain(SIMPLES_TOTAL_TAX_MESSAGE);
    expect(addTaxRevisionSchema.safeParse({ ...revision, simplesTotalTaxPercent: null, expectedVersion: 1 }).success).toBe(true);
    // O frontend antigo não envia a chave durante o deploy: vira null, sem quebrar.
    expect(addTaxRevisionSchema.parse({ ...revision, expectedVersion: 1 }).simplesTotalTaxPercent).toBeNull();
  });
  it('a alíquota do Simples sozinha conta como sugestão; sem ela e sem os outros campos, não', () => {
    const empty = { ...revision, issRatePercent: null, expectedVersion: 1 };
    expect(addTaxRevisionSchema.safeParse({ ...empty, simplesTotalTaxPercent: '6,00' }).success).toBe(true);
    expect(addTaxRevisionSchema.safeParse({ ...empty, simplesTotalTaxPercent: null }).success).toBe(false);
  });
  it('resolveTax: o snapshot leva o campo só quando preenchido (a chave de 2026 não muda)', async () => {
    const fiscal = new FiscalService(adminContextDatabaseOf(env.db));
    await setMeEpp(env.db, world, null); // a alíquota só é gravada para ME/EPP (Spec Anexo IV D9)
    const [service] = (await env.db.insert(s.services).values({ companyId: world.company, name: 'Serviço do controle', nationalTaxCode: '171401' }).returning());
    const withValue = await fiscal.createTaxProfile(world.company, world.owner, createTaxProfileSchema.parse({
      name: 'Com alíquota', scope: 'SERVICE', serviceId: service.id, municipalityIbgeCode: null, isDefault: true, revision: { ...onlySimples, simplesTotalTaxPercent: '8,5', inssRatePercent: '11' } }));
    expect(withValue.revisions[0].simplesTotalTaxPercent).toBe('8.50');
    const resolved = await fiscal.resolveTax(world.company, service.id, COMPETENCE, null);
    expect(resolved?.snapshot).toMatchObject({ profileId: withValue.id, simplesTotalTaxPercent: '8.50' });
    const [other] = (await env.db.insert(s.services).values({ companyId: world.company, name: 'Outro serviço', nationalTaxCode: '171401' }).returning());
    await env.db.update(s.companies).set({ simplesNationalOption: '2' }).where(eq(s.companies.id, world.company)); // MEI: a revisão sem alíquota é válida
    await fiscal.createTaxProfile(world.company, world.owner, createTaxProfileSchema.parse({
      name: 'Sem alíquota', scope: 'SERVICE', serviceId: other.id, municipalityIbgeCode: null, isDefault: true, revision }));
    const plain = await fiscal.resolveTax(world.company, other.id, COMPETENCE, null);
    expect('simplesTotalTaxPercent' in (plain?.snapshot ?? {})).toBe(false);
  });
});
