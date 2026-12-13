// backend/tests/rls/links-seed.ts
import { randomUUID } from 'node:crypto';
import * as s from '@gestaonf/database/schema';
import { seedCompany, type TestDb } from '../helpers/crm-test-env.js';

/**
 * Matriz da Spec 01 (seção 6), gravada pelo administrador (sem RLS):
 * contratação A (titular OA) com A1 ativa e A2 inativa; contratação B (titular U) com B1;
 * U colaborador só de A1; V colaborador de A2.
 */
export async function seedLinks(db: TestDb) {
  const a = await seedCompany(db, 'Empresa A1');
  const [a2] = await db.insert(s.companies).values({ accountId: a.accountId, tradeName: 'Empresa A2', status: 'INACTIVE' }).returning({ id: s.companies.id });
  await db.insert(s.companyUsers).values({ companyId: a2.id, userId: a.ownerId, role: 'OWNER' });
  const b = await seedCompany(db, 'Empresa B1');
  const u = b.ownerId;
  await db.insert(s.companyUsers).values({ companyId: a.companyId, userId: u, role: 'COLLABORATOR' });
  await db.insert(s.accountMembers).values({ accountId: a.accountId, userId: u, roleLabel: 'COLLABORATOR', permissions: [] });
  const [v] = await db.insert(s.users).values({ name: 'V', email: `${randomUUID()}@example.test`, emailVerifiedAt: new Date() }).returning({ id: s.users.id });
  await db.insert(s.companyUsers).values({ companyId: a2.id, userId: v.id, role: 'COLLABORATOR' });
  await db.insert(s.accountMembers).values({ accountId: a.accountId, userId: v.id, roleLabel: 'COLLABORATOR', permissions: [] });
  return { accountA: a.accountId, accountB: b.accountId, ownerA: a.ownerId, u, v: v.id, a1: a.companyId, a2: a2.id, b1: b.companyId };
}

export type LinksMatrix = Awaited<ReturnType<typeof seedLinks>>;

/** Formulário mínimo para o resolvedor público. */
export async function seedForm(db: TestDb, companyId: string, ownerId: string, slug: string, deleted = false) {
  const [form] = await db.insert(s.crmForms).values({
    companyId, name: 'Campanha', slug, fields: [], commandNamespace: 'teste', idempotencyKey: randomUUID(), requestHash: 'a'.repeat(64),
    createdByUserId: ownerId, updatedByUserId: ownerId, ...(deleted ? { deletedAt: new Date(), deletedByUserId: ownerId } : {}),
  }).returning({ id: s.crmForms.id });
  return form.id;
}
