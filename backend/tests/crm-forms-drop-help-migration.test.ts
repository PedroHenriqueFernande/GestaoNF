import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import * as s from '@gestaonf/database/schema';
import { createTestDatabase, seedCompany } from './helpers/crm-test-env.js';

// O journal inicia em 0. A migration 0055 vem depois de 55 entradas.
const migrationsBeforeDropHelp = 55;
const optionId = randomUUID();
const fieldWithHelp = { id: randomUUID(), kind: 'SELECT', label: 'Interesse', help: 'Escolha um', required: false, options: [{ id: optionId, label: 'A' }] };
const fixed = [{ id: 'name', system: true, label: 'Nome', help: 'Seu nome' }, { id: 'phone', system: true, label: 'Telefone', help: null }, { id: 'email', system: true, label: 'E-mail' }];

let env: Awaited<ReturnType<typeof createTestDatabase>>;
let active: typeof s.crmForms.$inferSelect;
let deleted: typeof s.crmForms.$inferSelect;

function row(companyId: string, slug: string, extra: Partial<typeof s.crmForms.$inferInsert> = {}) {
  return {
    companyId, name: slug, slug, fields: [...fixed, fieldWithHelp], commandNamespace: 'teste', idempotencyKey: randomUUID(), requestHash: 'a'.repeat(64), ...extra,
  };
}

beforeAll(async () => {
  env = await createTestDatabase('forms_drop_help');
  await env.migrate(migrationsBeforeDropHelp);
  const seed = await seedCompany(env.db);
  [active] = await env.db.insert(s.crmForms).values(row(seed.companyId, 'ativo-com-ajuda', { createdByUserId: seed.ownerId, updatedByUserId: seed.ownerId })).returning();
  [deleted] = await env.db.insert(s.crmForms).values(row(seed.companyId, 'excluido-com-ajuda', {
    createdByUserId: seed.ownerId, updatedByUserId: seed.ownerId, deletedAt: new Date(), deletedByUserId: seed.ownerId,
  })).returning();
  await env.migrate(1);
});

afterAll(async () => { await env?.drop(); });

describe('migration 0055: remove a ajuda dos campos', () => {
  it('limpa formulários ativos e excluídos preservando ordem, demais chaves, version e updated_at', async () => {
    for (const before of [active, deleted]) {
      const [after] = await env.db.select().from(s.crmForms).where(eq(s.crmForms.id, before.id));
      expect(JSON.stringify(after.fields)).not.toContain('"help"');
      expect(after.fields).toEqual([
        { id: 'name', system: true, label: 'Nome' }, { id: 'phone', system: true, label: 'Telefone' }, { id: 'email', system: true, label: 'E-mail' },
        { id: fieldWithHelp.id, kind: 'SELECT', label: 'Interesse', required: false, options: [{ id: optionId, label: 'A' }] },
      ]);
      expect(after.version).toBe(before.version);
      expect(after.updatedAt).toEqual(before.updatedAt);
    }
  });

  it('religa o trigger: formulário excluído continua imutável', async () => {
    await expect(env.db.update(s.crmForms).set({ name: 'x' }).where(eq(s.crmForms.id, deleted.id))).rejects.toThrow();
  });
});
