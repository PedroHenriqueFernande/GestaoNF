import { adminContextDatabaseOf } from './helpers/crm-test-env.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { DatabaseService } from '../src/database/database.module.js';
import { addTaxRevisionSchema, createTaxProfileSchema } from '../src/fiscal/fiscal.schemas.js';
import { FiscalService } from '../src/fiscal/fiscal.service.js';
import { COMPETENCE, createIsolatedDatabase, createWorld, type World } from './nfse-fixtures.js';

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
