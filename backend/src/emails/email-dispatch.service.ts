import { Inject, Injectable, Logger } from '@nestjs/common';
import { accounts, companies, companyUsers, emailAttachments, emailMessages, passwordResetTokens, signupRequests, userInvitations, userInvitationCompanies } from '@gestaonf/database/schema';
import { and, asc, desc, eq, inArray, lte, or, sql } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import { DatabaseService } from '../database/database.module.js';
import { MAX_CONTEXT_COMPANIES, runWithContext } from '../database/tenant-context.js';
import { allowedTestRecipient } from './emails.config.js';
import { EmailsService, type EmailTransaction } from './emails.service.js';
import { EmailProviderError, ResendProviderService } from './resend-provider.service.js';
import { EmailPayloadService } from './email-payload.service.js';
import { companyOperational, companyReadable } from '../accounts/account-policy.js';

/** O lease precisa superar o timeout do provedor (15 s, ou 60 s com anexo) mais a leitura e a codificação do anexo, com margem. */
export const LEASE_MS = 60_000;
export const LEASE_WITH_ATTACHMENT_MS = 120_000;

/**
 * Spec Endurecimento E4.1: a mensagem de conta só sai enquanto o segredo que ela carrega ainda vale.
 * Prefixos conhecidos: password-reset:<id> (E4) e signup:<id>:<versão> (E5). Prefixo desconhecido ou linha apagada pela limpeza: não sai (falha fechada).
 */
async function accountSecretUsable(tx: EmailTransaction, ref: string, now: Date): Promise<boolean> {
  const reset = /^password-reset:([0-9a-f-]{36})$/.exec(ref);
  if (reset) {
    const [token] = await tx.select({ consumedAt: passwordResetTokens.consumedAt, supersededAt: passwordResetTokens.supersededAt, expiresAt: passwordResetTokens.expiresAt })
      .from(passwordResetTokens).where(eq(passwordResetTokens.id, reset[1])).limit(1);
    return !!token && !token.consumedAt && !token.supersededAt && token.expiresAt > now;
  }
  const signup = /^signup:([0-9a-f-]{36}):(\d+)$/.exec(ref);
  if (signup) {
    const [pending] = await tx.select({ consumedAt: signupRequests.consumedAt, codeVersion: signupRequests.codeVersion, expiresAt: signupRequests.expiresAt })
      .from(signupRequests).where(eq(signupRequests.id, signup[1])).limit(1);
    // Spec Endurecimento E5.2: só o código da versão vigente sai; reenvio, consumo ou vencimento cancelam o anterior.
    return !!pending && !pending.consumedAt && pending.codeVersion === Number(signup[2]) && pending.expiresAt > now;
  }
  return false;
}

@Injectable()
export class EmailDispatchService {
  private readonly logger = new Logger(EmailDispatchService.name);
  constructor(@Inject(DatabaseService) private readonly database: DatabaseService, @Inject(ResendProviderService) private readonly provider: ResendProviderService, @Inject(EmailsService) private readonly emails: EmailsService, @Inject(EmailPayloadService) private readonly payloads: EmailPayloadService) {}

  /**
   * R25 (Spec RLS 01): as checagens nas tabelas protegidas saem da transação do claim e viram consultas avulsas, no contexto de job das
   * empresas da própria linha. Em READ COMMITTED, cada comando vê o mesmo que veria dentro do claim, que não altera essas tabelas.
   * Lotes de até MAX_CONTEXT_COMPANIES: um convite nunca fica preso por ter muitas empresas.
   */
  private async usableCompanies(companyIds: string[], authorId: string | null) {
    const usable: { id: string }[] = [];
    for (let i = 0; i < companyIds.length; i += MAX_CONTEXT_COMPANIES) {
      const chunk = companyIds.slice(i, i + MAX_CONTEXT_COMPANIES);
      usable.push(...await runWithContext({ kind: 'job', userId: authorId, companyIds: chunk }, () =>
        this.database.db.select({ id: companies.id }).from(companies).where(and(inArray(companies.id, chunk), companyOperational(companies.id)))));
    }
    return usable;
  }

  private async authorMembership(companyId: string, authorId: string) {
    const [member] = await runWithContext({ kind: 'job', userId: authorId, companyIds: [companyId] }, () =>
      this.database.db.select({ id: companyUsers.userId, ownerUserId: accounts.ownerUserId, operational: sql<boolean>`${companyOperational(companies.id)}` }).from(companyUsers)
        .innerJoin(companies, eq(companies.id, companyUsers.companyId)).innerJoin(accounts, eq(accounts.id, companies.accountId))
        .where(and(eq(companyUsers.companyId, companyId), eq(companyUsers.userId, authorId), eq(companyUsers.status, 'ACTIVE'), eq(companies.status, 'ACTIVE'), companyReadable(companies.id)))
        .limit(1));
    return member;
  }

  /**
   * R8 (Spec RLS 02): convite e empresas alvo lidos fora da transação do claim, no contexto da contratação da empresa da linha
   * (origem R4g). Nulo quando não dá para ler no contexto certo; o claim cancela sem enviar (falha fechada).
   * Invariante: users.service.ts enfileira o convite com company_id de uma empresa do próprio convite, da mesma contratação.
   */
  private async invitationState(row: { invitationId: string | null; companyId: string | null; createdByUserId: string | null }) {
    const { invitationId, companyId, createdByUserId: authorId } = row;
    if (!invitationId || !companyId) return null;
    const [company] = await runWithContext({ kind: 'job', userId: authorId, companyIds: [companyId] }, () =>
      this.database.db.select({ accountId: companies.accountId }).from(companies).where(eq(companies.id, companyId)));
    if (!company) return null;
    return runWithContext({ kind: 'job', userId: authorId, companyIds: [], accountIds: [company.accountId] }, () =>
      this.database.db.transaction(async tx => {
        const [invite] = await tx.select().from(userInvitations).where(eq(userInvitations.id, invitationId));
        if (!invite) return null;
        const targets = await tx.select({ id: userInvitationCompanies.companyId }).from(userInvitationCompanies).where(eq(userInvitationCompanies.invitationId, invitationId));
        return { invite, targets };
      }));
  }

  async dispatchOne() {
    if (!this.provider.config.enabled) return;
    const claimed = await this.database.db.transaction(async tx => {
      const lock = await tx.execute(sql`select pg_try_advisory_xact_lock(hashtextextended('resend-dispatch',0)) as acquired`);
      if (!lock[0]?.acquired) return null;
      const now = new Date();
      const [last] = await tx.select({ at: emailMessages.lastAttemptAt }).from(emailMessages).where(sql`${emailMessages.lastAttemptAt} is not null`).orderBy(desc(emailMessages.lastAttemptAt)).limit(1);
      if (last?.at && now.getTime() - last.at.getTime() < 1000) return null;
      const [row] = await tx.select().from(emailMessages).where(or(and(inArray(emailMessages.sendStatus, ['QUEUED', 'RETRYING']), lte(emailMessages.availableAt, now)), and(eq(emailMessages.sendStatus, 'SENDING'), lte(emailMessages.leaseUntil, now)))).orderBy(asc(emailMessages.availableAt), asc(emailMessages.createdAt)).limit(1).for('update', { skipLocked: true });
      if (!row) return null;
      const cancel = async () => {
        await tx.update(emailMessages).set({ sendStatus: 'CANCELED', encryptedPayload: null, encryptionKeyId: null, leaseToken: null, leaseUntil: null, updatedAt: now }).where(eq(emailMessages.id, row.id)); return null;
      };
      if (row.invitationId) {
        const state = await this.invitationState(row);
        if (!state) return cancel();
        const { invite, targets } = state;
        const usable = targets.length ? await this.usableCompanies(targets.map(t => t.id), row.createdByUserId) : [];
        if (!invite || invite.status !== 'PENDING' || invite.version !== row.invitationVersion || invite.expiresAt <= now || !targets.length || usable.length !== targets.length) return cancel();
      }
      if (row.sensitiveRef && !(await accountSecretUsable(tx, row.sensitiveRef, now))) return cancel();
      const finish = async (code: string) => { await tx.update(emailMessages).set({ sendStatus: row.mayHaveSent ? 'UNKNOWN' : 'FAILED', lastErrorCode: code, leaseToken: null, leaseUntil: null, updatedAt: now }).where(eq(emailMessages.id, row.id)); return null; };
      if (row.firstAttemptAt && now.getTime() - row.firstAttemptAt.getTime() >= 23 * 60 * 60_000) return finish('idempotency_window_expired');
      if (row.attempts >= 8) return finish('attempts_exhausted');
      const companyId = row.companyId, authorId = row.createdByUserId;
      // Mensagens de conta (Spec Endurecimento E4.1) não têm empresa nem autor: sem checagem de vínculo nem supressão por empresa.
      if (companyId && authorId) {
        const member = await this.authorMembership(companyId, authorId);
        if (!member) return finish('company_access_revoked');
        // Spec Planos 11.4: o envio da empresa só leitura é cancelado (UNKNOWN se pode já ter saído), com o código COMPANY_READ_ONLY.
        if (!member.operational) {
          await tx.update(emailMessages).set({ sendStatus: row.mayHaveSent ? 'UNKNOWN' : 'CANCELED', lastErrorCode: 'COMPANY_READ_ONLY', leaseToken: null, leaseUntil: null, ...(row.mayHaveSent ? {} : { encryptedPayload: null, encryptionKeyId: null }), updatedAt: now }).where(eq(emailMessages.id, row.id));
          return null;
        }
        if (['MESSAGE', 'TEST'].includes(row.purpose) && member.ownerUserId !== authorId) return finish('send_permission_revoked');
      }
      const config = this.provider.config;
      if (config.testMode && !allowedTestRecipient(row.toAddress, config)) return finish('test_recipient_restricted');
      // A row keeps its original test-mode and sender snapshot across configuration changes.
      if (row.testMode !== config.testMode || row.fromAddress !== config.from) return finish('configuration_changed');
      if (!config.testMode && companyId) {
        const [suppressed] = await tx.select({ id: emailMessages.id }).from(emailMessages).where(and(eq(emailMessages.companyId, companyId), eq(emailMessages.toAddress, row.toAddress), inArray(emailMessages.deliveryStatus, ['BOUNCED', 'COMPLAINED', 'SUPPRESSED']))).limit(1);
        if (suppressed) return finish('recipient_suppressed');
      }
      const [attached] = await tx.select({ id: emailAttachments.id }).from(emailAttachments).where(eq(emailAttachments.emailMessageId, row.id)).limit(1);
      const [result] = await tx.update(emailMessages).set({ sendStatus: 'SENDING', attempts: row.attempts + 1, firstAttemptAt: row.firstAttemptAt ?? now, lastAttemptAt: now, leaseToken: randomUUID(), leaseUntil: new Date(now.getTime() + (attached ? LEASE_WITH_ATTACHMENT_MS : LEASE_MS)), mayHaveSent: true, updatedAt: now }).where(eq(emailMessages.id, row.id)).returning();
      return { row: result, previouslyUncertain: row.mayHaveSent };
    });
    if (!claimed) return;
    const { row, previouslyUncertain } = claimed;
    // AAD do payload cifrado: convite (id:versão) ou mensagem de conta (sensitive_ref). Sem AAD, o conteúdo está em texto puro.
    const aad = row.invitationId ? `${row.invitationId}:${row.invitationVersion}` : row.sensitiveRef;
    let providerId: string | null = null, failure: EmailProviderError | null = null;
    // Bytes congelados no enfileiramento: a retentativa reenvia o mesmo anexo com a mesma Idempotency-Key.
    const attachments = await this.database.db.select({ filename: emailAttachments.filename, content: emailAttachments.content })
      .from(emailAttachments).where(eq(emailAttachments.emailMessageId, row.id)).orderBy(asc(emailAttachments.filename));
    try {
      let content: { text: string; html: string };
      try { content = aad ? this.payloads.decrypt(row.encryptedPayload!, row.encryptionKeyId!, aad) : { text: row.textBody!, html: row.htmlBody! }; }
      catch { throw new EmailProviderError('sensitive_payload_unavailable', false, false); }
      providerId = await this.provider.send({ from: row.fromAddress, to: row.toAddress, subject: row.subject, ...content, ...(row.replyTo ? { reply_to: row.replyTo } : {}), ...(attachments.length ? { attachments: attachments.map(item => ({ filename: item.filename, content: item.content.toString('base64') })) } : {}) }, `gestaonf-email/${row.id}`);
    }
    catch (error) { failure = error instanceof EmailProviderError ? error : new EmailProviderError('network_error', true, true); }
    await this.database.db.transaction(async tx => {
      const [current] = await tx.select().from(emailMessages).where(and(eq(emailMessages.id, row.id), eq(emailMessages.leaseToken, row.leaseToken!))).for('update');
      if (!current) return;
      const now = new Date();
      if (providerId) {
        const [accepted] = await tx.update(emailMessages).set({ sendStatus: 'ACCEPTED', providerEmailId: providerId, acceptedAt: now, lastErrorCode: null, leaseToken: null, leaseUntil: null, ...(aad ? { encryptedPayload: null, encryptionKeyId: null } : {}), updatedAt: now }).where(eq(emailMessages.id, row.id)).returning();
        await this.emails.applyEvents(tx, accepted);
      } else {
        const ambiguous = previouslyUncertain || failure!.ambiguous;
        const deadline = row.firstAttemptAt!.getTime() + 23 * 60 * 60_000;
        const next = new Date(now.getTime() + Math.max(Math.min(60 * 60_000, 5_000 * 2 ** row.attempts), failure!.retryAfterMs));
        const retry = failure!.retryable && row.attempts < 8 && next.getTime() < deadline;
        await tx.update(emailMessages).set({ sendStatus: retry ? 'RETRYING' : ambiguous ? 'UNKNOWN' : 'FAILED', mayHaveSent: ambiguous, availableAt: next, lastErrorCode: failure!.code, leaseToken: null, leaseUntil: null, updatedAt: now }).where(eq(emailMessages.id, row.id));
      }
    });
    this.logger.log({ event: 'email_dispatch', emailId: row.id, result: providerId ? 'ACCEPTED' : failure!.code });
  }
}
