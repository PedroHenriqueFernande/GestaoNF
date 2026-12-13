import type { AccountDb } from '../accounts/account-policy.js';
import { BadRequestException, ConflictException, ForbiddenException, HttpException, Inject, Injectable, Logger, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { companies, emailAttachments, emailEvents, emailMessages } from '@gestaonf/database/schema';
import { and, count, desc, eq, gte, inArray, isNull, sql } from 'drizzle-orm';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { DatabaseService } from '../database/database.module.js';
import { AccountOwnerRequiredException } from '../permissions/actor.js';
import { assertMembershipMode, resolveMemberships, type AccessMode } from '../permissions/permission-resolver.js';
import { parseInput } from '../common/validate.js';
import { webOrigin } from '../common/web-origin.js';
import { allowedTestRecipient, emailAddress } from './emails.config.js';
import { emailKeySchema, emailWebhookSchema, sendEmailSchema } from './emails.schemas.js';
import { renderEmail } from './email-template.js';
import { ResendProviderService } from './resend-provider.service.js';
import { EmailPayloadService } from './email-payload.service.js';
import { escapeEmailHtml } from './email-template.js';

/** Limite do anexo congelado. 10 MB brutos ficam abaixo dos 40 MB do Resend depois do base64. */
export const EMAIL_ATTACHMENT_MAX_BYTES = 10 * 1024 * 1024;
export type EmailAttachmentInput = { filename: string; contentType: string; content: Buffer };
/** Código estável das recusas desta base (`{ code, message }` no corpo do HttpException). */
export function emailErrorCode(error: unknown): string | undefined {
  if (!(error instanceof HttpException)) return undefined;
  const response = error.getResponse();
  return typeof response === 'object' && response !== null && 'code' in response && typeof response.code === 'string' ? response.code : undefined;
}

/** Spec Endurecimento E4.1: corpo único do 503 de e-mail de conta (teto, chave ou origem). */
export const accountEmailUnavailable = () => new ServiceUnavailableException({ code: 'EMAIL_TEMPORARILY_UNAVAILABLE', message: 'Não foi possível enviar o e-mail agora. Tente novamente mais tarde.' });

export type EmailContext = { companyId: string; userId: string };
export type EmailTransaction = Parameters<Parameters<DatabaseService['db']['transaction']>[0]>[0];
export type EmailRow = typeof emailMessages.$inferSelect;
/** Finalidades sem empresa (Spec Endurecimento E4.1); o CHECK `email_messages_account_purpose_chk` usa a mesma lista. */
export type AccountEmailPurpose = 'SIGNUP_CODE' | 'SIGNUP_EXISTING_ACCOUNT' | 'PASSWORD_RESET' | 'PASSWORD_CHANGED' | 'BILLING_ALERT';
export type AccountEmailInput = {
  purpose: AccountEmailPurpose;
  to: string;
  key: string;
  subject: string;
  text: string;
  html: string;
  /** Presente quando o conteúdo carrega segredo (link ou código): vai cifrado, com AAD = sensitiveRef. */
  sensitiveRef?: string;
  /** Mostrado no log só com AUTH_DEV_LOG_SECRETS=true, fora de produção. */
  devSecret?: string;
};
export const DELIVERY_PRIORITY: Record<string, number> = { PENDING: 0, SENT: 1, DELAYED: 2, FAILED: 3, SUPPRESSED: 4, DELIVERED: 5, BOUNCED: 6, COMPLAINED: 7 };
export const EVENT_STATUS: Record<string, string> = { 'email.sent': 'SENT', 'email.delivery_delayed': 'DELAYED', 'email.delivered': 'DELIVERED', 'email.failed': 'FAILED', 'email.suppressed': 'SUPPRESSED', 'email.bounced': 'BOUNCED', 'email.complained': 'COMPLAINED' };
export function publicEmail(row: EmailRow) {
  return { id: row.id, companyId: row.companyId, purpose: row.purpose, to: row.toAddress, subject: row.subject, testMode: row.testMode, sendStatus: row.sendStatus, deliveryStatus: row.deliveryStatus, attempts: row.attempts, lastErrorCode: row.lastErrorCode, createdAt: row.createdAt, acceptedAt: row.acceptedAt };
}

@Injectable()
export class EmailsService {
  private readonly logger = new Logger(EmailsService.name);
  constructor(@Inject(DatabaseService) private readonly database: DatabaseService, @Inject(ResendProviderService) readonly provider: ResendProviderService, @Inject(EmailPayloadService) private readonly payloads: EmailPayloadService) {}
  async member(ctx: EmailContext, mode: AccessMode, tx: AccountDb = this.database.db) {
    const [membership] = await resolveMemberships(tx, ctx.userId, [ctx.companyId]);
    if (!membership) throw new ForbiddenException({ code: 'EMAIL_SENDER_NOT_MEMBER', message: 'Sem acesso à empresa' });
    assertMembershipMode(membership, mode, 'emails');
    const [company] = await tx.select({ name: companies.tradeName }).from(companies).where(eq(companies.id, ctx.companyId)).limit(1);
    return { accountOwner: membership.actor.accountOwner, name: company.name };
  }
  async capabilities(ctx: EmailContext) {
    const member = await this.member(ctx, 'read'); const c = this.provider.config;
    return { enabled: c.enabled, testMode: c.testMode, webhookConfigured: !!c.webhookSecret, canSend: member.accountOwner, sender: c.from, testRecipient: member.accountOwner ? c.testRecipient : null, dailyLimit: c.dailyLimit };
  }
  async send(ctx: EmailContext, input: z.output<typeof sendEmailSchema>, key: string) {
    const member = await this.member(ctx, 'write');
    if (!member.accountOwner) throw new AccountOwnerRequiredException();
    return this.enqueue(ctx, input, key, 'MESSAGE');
  }
  async test(ctx: EmailContext, scenario: string, key: string) {
    const member = await this.member(ctx, 'write');
    if (!member.accountOwner) throw new AccountOwnerRequiredException();
    const to = scenario === 'OWN' ? this.provider.config.testRecipient : `${scenario.toLowerCase()}@resend.dev`;
    if (!to) throw new ServiceUnavailableException('Configure RESEND_TEST_RECIPIENT');
    return this.enqueue(ctx, { to, subject: 'Teste de e-mail do GestãoNF', message: `O envio de e-mails de ${member.name} está conectado ao Resend.\n\nEste é um teste da infraestrutura de e-mails do sistema.` }, key, 'TEST');
  }
  async enqueue(ctx: EmailContext, input: z.output<typeof sendEmailSchema>, key: string, purpose: string) {
    return this.database.db.transaction(tx => this.enqueueInTx(tx, ctx, input, key, purpose));
  }
  // Future modules can call this inside the same transaction as their business change.
  async enqueueInTx(tx: EmailTransaction, ctx: EmailContext, rawInput: z.output<typeof sendEmailSchema>, rawKey: string, rawPurpose: string, sensitive?: { id: string; version: number; html: string; text: string }, attachment?: EmailAttachmentInput) {
    const input = parseInput(sendEmailSchema, rawInput), key = parseInput(emailKeySchema, rawKey);
    const purpose = parseInput(z.string().regex(/^[A-Z0-9_]{1,64}$/), rawPurpose);
    if (attachment && (attachment.content.length < 1 || attachment.content.length > EMAIL_ATTACHMENT_MAX_BYTES)) throw new BadRequestException({ code: 'EMAIL_ATTACHMENT_SIZE', message: 'Anexo acima do limite de 10 MB.' });
    const attachmentSha256 = attachment ? createHash('sha256').update(attachment.content).digest('hex') : null;
    const member = await this.member(ctx, 'write', tx);
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`emails-admission:${ctx.companyId}`},0))`);
    const hash = createHash('sha256').update(JSON.stringify({ ...input, purpose, ...(sensitive ? { invitationId: sensitive.id, invitationVersion: sensitive.version } : {}), ...(attachment ? { attachment: { filename: attachment.filename, sha256: attachmentSha256 } } : {}) })).digest('hex');
    const [existing] = await tx.select().from(emailMessages).where(and(eq(emailMessages.companyId, ctx.companyId), eq(emailMessages.requestKey, key))).limit(1);
    if (existing) {
      if (existing.requestHash !== hash || existing.createdByUserId !== ctx.userId) throw new ConflictException({ code: 'EMAIL_KEY_REUSED', message: 'Chave de envio já usada em outra solicitação' });
      return publicEmail(existing);
    }
    const c = this.provider.config;
    if (!c.enabled) throw new ServiceUnavailableException({ code: 'EMAIL_DISABLED', message: 'Envio de e-mails ainda não ativado' });
    if (c.testMode && !allowedTestRecipient(input.to, c)) throw new BadRequestException({ code: 'EMAIL_RECIPIENT_NOT_ALLOWED', message: 'Sem domínio próprio, envie ao e-mail da conta Resend ou aos destinatários de simulação' });
    const [suppression] = await tx.select({ id: emailMessages.id }).from(emailMessages).where(and(eq(emailMessages.companyId, ctx.companyId), eq(emailMessages.toAddress, input.to), inArray(emailMessages.deliveryStatus, ['BOUNCED', 'COMPLAINED', 'SUPPRESSED']))).limit(1);
    if (suppression && !c.testMode) throw new ConflictException({ code: 'EMAIL_RECIPIENT_SUPPRESSED', message: 'Envio bloqueado: destinatário rejeitado ou marcado como spam' });
    const dayStart = new Date(); dayStart.setUTCHours(0, 0, 0, 0);
    const [usage] = await tx.select({ value: count() }).from(emailMessages).where(and(eq(emailMessages.companyId, ctx.companyId), gte(emailMessages.createdAt, dayStart)));
    if (usage.value >= c.dailyLimit) throw new HttpException({ code: 'EMAIL_DAILY_LIMIT', message: 'Limite diário de e-mails desta empresa atingido' }, 429);
    const content = renderEmail(member.name, input.subject, input.message);
    const encrypted = sensitive ? this.payloads.encrypt(sensitive, `${sensitive.id}:${sensitive.version}`) : {};
    const [row] = await tx.insert(emailMessages).values({ companyId: ctx.companyId, createdByUserId: ctx.userId, requestKey: key, requestHash: hash, purpose, fromAddress: c.from, toAddress: input.to, replyTo: c.replyTo, subject: input.subject, textBody: sensitive ? null : content.text, htmlBody: sensitive ? null : content.html, testMode: c.testMode, ...encrypted, ...(sensitive ? { invitationId: sensitive.id, invitationVersion: sensitive.version } : {}) }).returning();
    if (attachment) await tx.insert(emailAttachments).values({ emailMessageId: row.id, filename: attachment.filename, contentType: attachment.contentType, content: attachment.content, sizeBytes: attachment.content.length, sha256: attachmentSha256! });
    return publicEmail(row);
  }
  async enqueueInvitationInTx(tx: EmailTransaction, ctx: EmailContext, invite: { id: string; version: number; email: string; name: string; accountName: string; companies: string[] }, token: string) {
    this.payloads.requireKey();
    const base = webOrigin();
    if (!base) throw new ServiceUnavailableException('WEB_ORIGIN inválido para convites');
    const link = new URL('/aceitar-convite', base); link.hash = `token=${token}`;
    const subject = 'Convite para acessar o GestãoNF';
    const message = `Olá, ${invite.name}.\nVocê foi convidado por ${invite.accountName} para acessar: ${invite.companies.join(', ')}.\nAceite em até 24 horas: ${link.href}`;
    const content = renderEmail(invite.accountName, subject, message);
    content.html = content.html.replace('</h1>', `</h1><p><a href="${escapeEmailHtml(link.href)}" style="display:inline-block;background:#126b82;color:white;padding:12px 20px;text-decoration:none;border-radius:4px">Aceitar convite</a></p>`);
    return this.enqueueInTx(tx, ctx, { to: invite.email, subject, message }, `user-invitation/${invite.id}/${invite.version}`, 'USER_INVITATION', { id: invite.id, version: invite.version, ...content });
  }
  /** Spec Endurecimento E4.1 (C-E4.1): 503 igual para todos os ramos, conferido antes de consultar a pessoa. */
  async assertAccountEmailAvailable(db: Pick<DatabaseService['db'], 'select'> = this.database.db) {
    const c = this.provider.config;
    if (!c.enabled && c.production) throw new ServiceUnavailableException({ code: 'EMAIL_DISABLED', message: 'Envio de e-mails ainda não ativado' });
    if (!webOrigin()) {
      this.logger.error({ event: 'account_email_misconfigured', reason: 'web_origin' });
      throw accountEmailUnavailable();
    }
    if (c.enabled || c.production) {
      try { this.payloads.requireKey(); } catch {
        this.logger.error({ event: 'account_email_misconfigured', reason: 'payload_key' });
        throw accountEmailUnavailable();
      }
    }
    const dayStart = new Date(); dayStart.setUTCHours(0, 0, 0, 0);
    const [usage] = await db.select({ value: count() }).from(emailMessages).where(and(isNull(emailMessages.companyId), gte(emailMessages.createdAt, dayStart)));
    if (usage.value >= c.accountDailyLimit) throw accountEmailUnavailable();
  }

  /**
   * Spec Endurecimento E4.1: e-mail de conta (sem empresa), na transação do fluxo que o origina.
   * Devolve null quando o envio é pulado fora de produção (modo teste ou Resend desligado); quem chama responde igual.
   */
  async enqueueAccountEmailInTx(tx: EmailTransaction, input: AccountEmailInput) {
    const c = this.provider.config;
    const to = parseInput(emailAddress, input.to);
    const key = parseInput(emailKeySchema, input.key);
    if (c.devLogSecrets && input.devSecret) this.logger.log({ event: 'account_email_dev_secret_logged', purpose: input.purpose, to, secret: input.devSecret });
    if (!c.enabled && !c.production) { this.logger.log({ event: 'account_email_skipped_disabled', purpose: input.purpose }); return null; }
    if (c.enabled && c.testMode && !allowedTestRecipient(to, c)) { this.logger.log({ event: 'account_email_skipped_test_mode', purpose: input.purpose }); return null; }
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended('emails-admission:account',0))`);
    const hash = createHash('sha256').update(JSON.stringify({ to, subject: input.subject, purpose: input.purpose, sensitiveRef: input.sensitiveRef ?? null, body: input.sensitiveRef ? null : input.text })).digest('hex');
    const [existing] = await tx.select().from(emailMessages).where(and(isNull(emailMessages.companyId), eq(emailMessages.requestKey, key))).limit(1);
    if (existing) {
      if (existing.requestHash !== hash) throw new ConflictException({ code: 'EMAIL_KEY_REUSED', message: 'Chave de envio já usada em outra solicitação' });
      return publicEmail(existing);
    }
    await this.assertAccountEmailAvailable(tx);
    const encrypted = input.sensitiveRef ? this.payloads.encrypt({ text: input.text, html: input.html }, input.sensitiveRef) : {};
    const [row] = await tx.insert(emailMessages).values({
      companyId: null, createdByUserId: null, requestKey: key, requestHash: hash, purpose: input.purpose, fromAddress: c.from, toAddress: to, replyTo: c.replyTo,
      subject: input.subject, textBody: input.sensitiveRef ? null : input.text, htmlBody: input.sensitiveRef ? null : input.html, testMode: c.testMode,
      sensitiveRef: input.sensitiveRef ?? null, ...encrypted,
    }).returning();
    return publicEmail(row);
  }
  async list(ctx: EmailContext, input: { limit: number; offset: number }) {
    const member = await this.member(ctx, 'read');
    if (!member.accountOwner) throw new AccountOwnerRequiredException();
    const filter = eq(emailMessages.companyId, ctx.companyId);
    const [rows, total] = await Promise.all([this.database.db.select().from(emailMessages).where(filter).orderBy(desc(emailMessages.createdAt), desc(emailMessages.id)).limit(input.limit).offset(input.offset), this.database.db.select({ value: count() }).from(emailMessages).where(filter)]);
    return { items: rows.map(publicEmail), total: total[0].value };
  }
  async get(ctx: EmailContext, id: string) {
    const member = await this.member(ctx, 'read');
    if (!member.accountOwner) throw new AccountOwnerRequiredException();
    const [row] = await this.database.db.select().from(emailMessages).where(and(eq(emailMessages.id, id), eq(emailMessages.companyId, ctx.companyId))).limit(1);
    if (!row) throw new NotFoundException('E-mail não encontrado');
    const events = row.providerEmailId ? await this.database.db.select({ type: emailEvents.eventType, occurredAt: emailEvents.occurredAt }).from(emailEvents).where(eq(emailEvents.providerEmailId, row.providerEmailId)).orderBy(emailEvents.occurredAt) : [];
    return { ...publicEmail(row), events };
  }
  async webhook(rawBody: string, headers: { id: string; timestamp: string; signature: string }) {
    const verified = this.provider.verifyWebhook(rawBody, headers);
    // Ignore unrelated event families; email events always have an email_id.
    if (!EVENT_STATUS[verified.type]) return { received: true };
    const event = parseInput(emailWebhookSchema, verified);
    await this.database.db.transaction(async tx => {
      const [inserted] = await tx.insert(emailEvents).values({ providerEventId: headers.id, providerEmailId: event.data.email_id, eventType: event.type, occurredAt: new Date(event.created_at) }).onConflictDoNothing().returning();
      if (!inserted) return;
      const [row] = await tx.select().from(emailMessages).where(eq(emailMessages.providerEmailId, event.data.email_id)).for('update');
      if (row) await this.applyEvents(tx, row);
    });
    return { received: true };
  }
  async applyEvents(tx: EmailTransaction, row: EmailRow) {
    if (!row.providerEmailId) return;
    const events = await tx.select().from(emailEvents).where(eq(emailEvents.providerEmailId, row.providerEmailId));
    let status = row.deliveryStatus;
    for (const event of events) { const candidate = EVENT_STATUS[event.eventType]; if (candidate && DELIVERY_PRIORITY[candidate] > DELIVERY_PRIORITY[status]) status = candidate; }
    if (status !== row.deliveryStatus) await tx.update(emailMessages).set({ deliveryStatus: status, updatedAt: new Date() }).where(eq(emailMessages.id, row.id));
  }
}
