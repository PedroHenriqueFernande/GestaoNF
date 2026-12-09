import { randomUUID } from 'node:crypto';
import { vi } from 'vitest';
import * as s from '@gestaonf/database/schema';
import type { PermissionKey } from '@gestaonf/permissions';
import type { TestDb } from './crm-test-env.js';

/**
 * Ambiente mínimo para o outbox de convites em modo de teste do Resend (nada é enviado de verdade).
 * Os serviços leem essas variáveis na construção: chame ANTES de criar o app.
 * Destinatários aceitos no modo de teste: delivered+<nome>@resend.dev.
 */
export function stubInvitationEmailEnv() {
  vi.stubEnv('RESEND_ENABLED', 'true');
  vi.stubEnv('RESEND_TEST_MODE', 'true');
  vi.stubEnv('RESEND_API_KEY', 're_teste');
  vi.stubEnv('RESEND_FROM', 'GestãoNF <onboarding@resend.dev>');
  vi.stubEnv('RESEND_TEST_RECIPIENT', 'delivered@resend.dev');
  vi.stubEnv('RESEND_REPLY_TO', '');
  vi.stubEnv('RESEND_WEBHOOK_SECRET', '');
  vi.stubEnv('EMAIL_COMPANY_DAILY_LIMIT', '100');
  vi.stubEnv('EMAIL_PAYLOAD_ENCRYPTION_KEY', Buffer.alloc(32, 3).toString('base64'));
  vi.stubEnv('EMAIL_PAYLOAD_ENCRYPTION_KEY_ID', 'teste');
  vi.stubEnv('EMAIL_PAYLOAD_PREVIOUS_KEYS', '{}');
  vi.stubEnv('WEB_ORIGIN', 'http://localhost:3001');
}

type Seed = { accountId: string; ownerId: string };

/** Pessoa com vínculo nas empresas indicadas (ACTIVE, salvo as de `inactiveIn`) e acesso na contratação. */
export async function seedPerson(db: TestDb, seed: Seed, input: {
  name: string; email: string; companyIds: string[]; inactiveIn?: string[]; roleLabel?: 'MANAGER' | 'COLLABORATOR'; permissions?: PermissionKey[];
}) {
  const roleLabel = input.roleLabel ?? 'COLLABORATOR';
  const [user] = await db.insert(s.users).values({ name: input.name, email: input.email, emailVerifiedAt: new Date() }).returning();
  for (const companyId of input.companyIds) {
    await db.insert(s.companyUsers).values({ companyId, userId: user.id, role: roleLabel, ...(input.inactiveIn?.includes(companyId) ? { status: 'INACTIVE' } : {}) });
  }
  await db.insert(s.accountMembers).values({ accountId: seed.accountId, userId: user.id, roleLabel, permissions: input.permissions ?? ['nero.use'] });
  return user.id;
}

/** Convite gravado direto no banco. Padrão: pendente, válido por 24 h e enviado há 2 minutos (fora do cooldown de 60 s). */
export async function seedInvitation(db: TestDb, seed: Seed, input: {
  name: string; email: string; companyIds: string[]; status?: 'PENDING' | 'ACCEPTED' | 'REVOKED' | 'EXPIRED';
  lastSentAt?: Date; expiresAt?: Date; acceptedByUserId?: string; resendCount?: number;
}) {
  const status = input.status ?? 'PENDING';
  const [invite] = await db.insert(s.userInvitations).values({
    accountId: seed.accountId, invitedName: input.name, emailNormalized: input.email, createdByUserId: seed.ownerId,
    tokenHash: randomUUID().replace(/-/g, '').padEnd(64, '0'), status, expiresAt: input.expiresAt ?? new Date(Date.now() + 86_400_000),
    lastSentAt: input.lastSentAt ?? new Date(Date.now() - 120_000),
    ...(input.resendCount !== undefined ? { resendCount: input.resendCount, resendDay: new Date().toISOString().slice(0, 10) } : {}),
    ...(status === 'ACCEPTED' ? { acceptedByUserId: input.acceptedByUserId ?? seed.ownerId, acceptedAt: new Date() } : {}),
    ...(status === 'REVOKED' ? { revokedAt: new Date() } : {}),
  }).returning();
  await db.insert(s.userInvitationCompanies).values(input.companyIds.map((companyId) => ({ invitationId: invite.id, accountId: seed.accountId, companyId })));
  return invite;
}

/** Vínculo ativo do Nero (WhatsApp) do usuário com a empresa, com conexão, número e desafio próprios. */
export async function linkNero(db: TestDb, userId: string, companyId: string) {
  const [connection] = await db.insert(s.whatsappConnections).values({ metaAppId: 'app', messagingAccountId: 'waba', phoneNumberId: `pn-${randomUUID()}`, displayPhoneNumber: '+5500000000000' }).returning();
  const [link] = await db.insert(s.whatsappLinks).values({ connectionId: connection.id, userId, senderId: randomUUID() }).returning();
  const [challenge] = await db.insert(s.whatsappLinkChallenges).values({
    connectionId: connection.id, userId, companyId, tokenHash: randomUUID().replace(/-/g, '').padEnd(64, '0'), status: 'CONFIRMED',
    candidateSenderId: link.senderId, expiresAt: new Date(Date.now() + 600_000), confirmedAt: new Date(),
  }).returning();
  const [association] = await db.insert(s.whatsappLinkCompanies).values({ linkId: link.id, connectionId: connection.id, userId, companyId, challengeId: challenge.id }).returning();
  return association;
}

/**
 * Pendências do Nero num vínculo, para conferir `revokeNero`. Em cada grupo, os primeiros ids são os que a revogação
 * cancela e o último é o controle que ela preserva (pedido COMPLETED, o desafio CONFIRMED do vínculo, saída SENT).
 */
export async function seedNeroBacklog(db: TestDb, association: typeof s.whatsappLinkCompanies.$inferSelect) {
  const { connectionId, linkId, userId, companyId, id: companyLinkId } = association;
  const requests: string[] = [];
  for (const status of ['AWAITING_REPLY', 'READY', 'PROCESSING', 'COMPLETED']) {
    const [event] = await db.insert(s.whatsappInboxEvents).values({ connectionId, providerMessageId: randomUUID(), senderId: randomUUID(), eventType: 'MESSAGE', messageType: 'text', messageText: 'teste', payload: {} }).returning();
    const [request] = await db.insert(s.whatsappRequests).values({ linkId, userId, companyLinkId, companyId, sourceInboxEventId: event.id, messageText: 'teste',
      selectionCode: randomUUID().slice(0, 16), options: [], status, expiresAt: new Date(Date.now() + 600_000) }).returning();
    requests.push(request.id);
  }
  const challenges: string[] = [];
  for (const status of ['PENDING', 'CANDIDATE']) {
    const [challenge] = await db.insert(s.whatsappLinkChallenges).values({ connectionId, userId, companyId, tokenHash: randomUUID().replace(/-/g, '').padEnd(64, '1'), status, expiresAt: new Date(Date.now() + 600_000) }).returning();
    challenges.push(challenge.id);
  }
  challenges.push(association.challengeId);
  const outbound: string[] = [];
  for (const status of ['QUEUED', 'SENDING', 'SENT']) {
    const [message] = await db.insert(s.whatsappOutboundMessages).values({ connectionId, linkId, companyId, companyLinkId, recipientId: 'destinatario', body: 'oi', logicalKey: randomUUID(), status }).returning();
    outbound.push(message.id);
  }
  return { requests, challenges, outbound };
}

/** Todas as linhas das tabelas que um ensaio ou uma operação recusada não pode tocar (Spec C1 INV-1), em ordem estável. */
export async function userTablesSnapshot(db: TestDb) {
  const order = <T>(rows: T[]) => rows.map((row) => JSON.stringify(row)).sort();
  return JSON.stringify([
    order(await db.select().from(s.userInvitations)), order(await db.select().from(s.emailMessages)),
    order(await db.select().from(s.userManagementCommands)), order(await db.select().from(s.userManagementEvents)),
    order(await db.select().from(s.companyUsers)), order(await db.select().from(s.whatsappLinkCompanies)),
    order(await db.select().from(s.whatsappRequests)), order(await db.select().from(s.whatsappOutboundMessages)),
  ]);
}
