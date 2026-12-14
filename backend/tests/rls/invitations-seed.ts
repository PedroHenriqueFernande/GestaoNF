// backend/tests/rls/invitations-seed.ts
import { randomBytes } from 'node:crypto';
import * as s from '@gestaonf/database/schema';
import { hashOpaqueToken } from '../../src/common/opaque-token.js';
import type { TestDb } from '../helpers/crm-test-env.js';
import { seedLinks } from './links-seed.js';

/** Convite pendente com token conhecido, mais um comando e um evento da mesma contratação. Gravado pelo administrador (sem RLS). */
export async function seedInvitation(db: TestDb, accountId: string, createdByUserId: string, companyIds: string[], email: string) {
  const token = randomBytes(32).toString('base64url');
  const [row] = await db.insert(s.userInvitations).values({ accountId, createdByUserId, invitedName: 'Convidado', emailNormalized: email,
    tokenHash: hashOpaqueToken(token), expiresAt: new Date(Date.now() + 86_400_000) }).returning({ id: s.userInvitations.id });
  await db.insert(s.userInvitationCompanies).values(companyIds.map((companyId) => ({ invitationId: row.id, accountId, companyId })));
  await db.insert(s.userManagementCommands).values({ accountId, actorUserId: createdByUserId, requestKey: `seed-${row.id}`, requestHash: 'a'.repeat(64),
    operation: 'INVITE', invitationId: row.id, result: { id: row.id } });
  await db.insert(s.userManagementEvents).values({ accountId, actorUserId: createdByUserId, invitationId: row.id, eventType: 'INVITATION_CREATED' });
  return { id: row.id, token };
}

/** Matriz da Spec 02 (seção 6): a da 01, mais um convite de A (A1 e A2) e um de B (B1). */
export async function seedInvitations(db: TestDb) {
  const m = await seedLinks(db);
  const invA = await seedInvitation(db, m.accountA, m.ownerA, [m.a1, m.a2], 'convidado-a@example.test');
  const invB = await seedInvitation(db, m.accountB, m.u, [m.b1], 'convidado-b@example.test');
  return { ...m, invA, invB };
}

export type InvitationsMatrix = Awaited<ReturnType<typeof seedInvitations>>;
