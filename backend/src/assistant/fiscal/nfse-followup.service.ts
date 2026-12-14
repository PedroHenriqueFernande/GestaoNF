// Acompanhamento fiscal do Nero (Spec Nero NFS-e D17, 9.3 e 10): lê o desfecho da SEFIN e avisa no WhatsApp com texto fixo.
// O módulo fiscal não conhece o Nero: aqui só se leem as tabelas fiscais pelas funções de nfse-rejections e nfse-sale-notes.
import { Inject, Injectable, Logger } from '@nestjs/common';
import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import { assistantActions, companies, neroConversations, neroNfseFollowups, nfseDocumentEvents, nfseDocuments, nfseDps, nfseEmissionRequests, sales,
  whatsappInboxEvents, whatsappLinkCompanies, whatsappLinks, whatsappOutboundMessages } from '@gestaonf/database/schema';
import { DatabaseService } from '../../database/database.module.js';
import { runWithContext } from '../../database/tenant-context.js';
import { asNfseEnvironment } from '../../fiscal/nfse-environments.js';
import { nfseDocumentPdf } from '../../fiscal/nfse-pdf.js';
import { cancellationOutcome, emissionOutcome } from '../../fiscal/nfse-rejections.js';
import { emissionDocuments, type SaleNote } from '../../fiscal/nfse-sale-notes.js';
import { can, readOnlyNeroMessage } from '../../permissions/actor.js';
import { WhatsAppOutboundService } from '../../whatsapp/whatsapp-outbound.service.js';
import { ConversationService } from '../conversation.service.js';
import { NeroDocumentDelivery, type UploadedDocument } from '../documents/document-delivery.js';
import { loadExecutionContext, type ExecutionContext } from '../execution-context.js';
import { expiredNotice, finalNotice, joinNumbers, noticeText, waitingNotice, type FollowupFacts } from '../nfse-texts.js';
import { deliverDocument } from '../tools/document-tools.js';

type Followup = typeof neroNfseFollowups.$inferSelect;
export type FollowupDecision = 'FINAL' | 'WAITING' | 'EXPIRED' | 'NONE';
const WAIT_MS = 60_000;
const EXPIRE_MS = 24 * 3_600_000;
const BATCH = 20;
const CAPTION_MAX = 1024;
/** RN26a: na quinta falha inesperada, a linha encerra sem mensagem e deixa de ocupar o lote. */
const MAX_FAILURES = 5;

/** RN22 a RN24, pura: o desfecho vence; sem ele, vencido às 24 h; aviso de espera único a partir de 60 s. */
export function followupDecision(row: Pick<Followup, 'createdAt' | 'waitingNoticeAt'>, final: boolean, now: Date): FollowupDecision {
  if (final) return 'FINAL';
  const age = now.getTime() - row.createdAt.getTime();
  if (age >= EXPIRE_MS) return 'EXPIRED';
  return age >= WAIT_MS && !row.waitingNoticeAt ? 'WAITING' : 'NONE';
}

type Facts = { final: boolean; facts: FollowupFacts; notes: SaleNote[] };

@Injectable()
export class NeroNfseFollowupService {
  private readonly logger = new Logger(NeroNfseFollowupService.name);

  constructor(
    @Inject(DatabaseService) private readonly database: DatabaseService,
    @Inject(WhatsAppOutboundService) private readonly outbound: WhatsAppOutboundService,
    @Inject(ConversationService) private readonly conversations: ConversationService,
    @Inject(NeroDocumentDelivery) private readonly delivery: NeroDocumentDelivery,
  ) {}

  /** Uma rodada: até 20 pendentes, do mais antigo ao mais novo, sem trava na leitura. Falha numa linha não para as outras. */
  async sweep(now = new Date()) {
    const rows = await this.database.db.select().from(neroNfseFollowups).where(eq(neroNfseFollowups.status, 'PENDING'))
      .orderBy(asc(neroNfseFollowups.createdAt)).limit(BATCH);
    let sent = 0;
    for (const row of rows) {
      try {
        if (await this.process(row, now)) sent++;
      } catch (error) {
        const closed = await this.recordFailure(row, now).catch(() => false);
        this.logger.warn({ event: 'nero_nfse_followup_failed', followupId: row.id, companyId: row.companyId, errorType: error instanceof Error ? error.name : 'Unknown', closed });
      }
    }
    return { scanned: rows.length, sent };
  }

  /** Conta a falha e, na quinta, encerra no mesmo UPDATE. Só linha PENDING; com o banco fora, este UPDATE também falha e nada encerra por engano. */
  private async recordFailure(row: Followup, now: Date) {
    const t = neroNfseFollowups;
    const giveUp = sql`${t.failures} + 1 >= ${MAX_FAILURES}`;
    const [after] = await this.database.db.update(t).set({
      failures: sql`${t.failures} + 1`,
      status: sql`CASE WHEN ${giveUp} THEN 'CANCELED' ELSE ${t.status} END`,
      outcome: sql`CASE WHEN ${giveUp} THEN 'FAILED' ELSE ${t.outcome} END`,
      closedAt: sql`CASE WHEN ${giveUp} THEN ${now.toISOString()}::timestamptz ELSE ${t.closedAt} END`,
    }).where(and(eq(t.id, row.id), eq(t.status, 'PENDING'))).returning({ status: t.status });
    return after?.status === 'CANCELED';
  }

  private async process(row: Followup, now: Date) {
    const { final, facts, notes } = await this.facts(row);
    const decision = followupDecision(row, final, now);
    if (decision === 'NONE') return false;
    const predecessor = await this.predecessor(row, decision, now);
    if (predecessor === 'WAIT') return false;
    const ctx = await this.access(row);
    if (!ctx) return this.close(row, now, { status: 'CANCELED', outcome: 'ACCESS_REVOKED', closedAt: now }, null);
    const origin = await this.origin(row);
    if (!origin) return this.close(row, now, { status: 'CANCELED', outcome: 'FAILED', closedAt: now }, null);
    const full = { ...facts, empresa: ctx.companyName } as FollowupFacts;
    const notice = decision === 'FINAL' ? finalNotice(full) : null;
    // Spec Planos RN-25: em só leitura o aviso sai, sem arquivo e sem o convite para pedir PDF/XML.
    const readOnly = ctx.actor.access === 'READ_ONLY';
    // D3 e RN25: PDF só na autorização, só das notas desta solicitação; staging recusado (conversa fechada, empresa fora do escopo) vira sufixo.
    let uploaded: UploadedDocument | null = null;
    const fileName = `nfse-pedido-${full.pedido}.pdf`;
    if (notice?.pdf && notes.length && !readOnly) {
      let bytes: Buffer | null = null;
      try {
        bytes = await nfseDocumentPdf(notes);
      } catch (error) {
        this.logger.warn({ event: 'nero_nfse_followup_pdf_failed', followupId: row.id, companyId: row.companyId, errorType: error instanceof Error ? error.name : 'Unknown' });
      }
      if (bytes) {
        const sent = await deliverDocument(this.delivery, ctx, { bytes, fileName, mimeType: 'application/pdf' });
        uploaded = 'uploaded' in sent ? sent.uploaded : null;
      }
    }
    const base = notice ? (readOnly ? notice.text : noticeText(notice, Boolean(uploaded))) : decision === 'WAITING' ? waitingNotice(full) : expiredNotice(full);
    const text = readOnly ? `${base}\n\n${readOnlyNeroMessage(ctx.companyName)}` : base;
    const update = decision === 'WAITING' ? { waitingNoticeAt: now }
      : notice ? { status: 'DONE', outcome: notice.outcome, closedAt: now } : { status: 'EXPIRED', outcome: 'EXPIRED', closedAt: now };
    return this.close(row, now, update, { decision, text, uploaded, fileName, predecessor, origin, caption: `NFS-e ${joinNumbers(notes.map((note) => note.number))} do pedido ${full.pedido}` });
  }

  /** Endereço de resposta da entrada de origem (D18). Sem remetente não há para onde responder (RN26a). */
  private async origin(row: Followup) {
    const [origin] = await this.database.db.select({ connectionId: whatsappInboxEvents.connectionId, senderId: whatsappInboxEvents.senderId, chatId: whatsappInboxEvents.chatId })
      .from(whatsappInboxEvents).where(eq(whatsappInboxEvents.id, row.originInboxEventId)).limit(1);
    return origin?.senderId ? { connectionId: origin.connectionId, senderId: origin.senderId, chatId: origin.chatId } : null;
  }

  /**
   * R1b (Spec RLS 03): os fatos leem `sales` (e as tabelas fiscais) no contexto de job da empresa da linha, como o `inCompany`
   * do nfse-worker (R25 da 01). Origem: `row.companyId`, gravado pela ação confirmada no contexto do usuário. A autoridade do
   * usuário é conferida depois, em `access()`; nada é enviado antes dela.
   */
  private facts(row: Followup): Promise<Facts> {
    return runWithContext({ kind: 'job', userId: null, companyIds: [row.companyId] }, () => this.readFacts(row));
  }

  /** Fatos do desfecho (RN22), sem dado pessoal; `empresa` entra depois da revalidação. */
  private async readFacts(row: Followup): Promise<Facts> {
    const db = this.database.db;
    if (row.kind === 'CANCELLATION') {
      const [event] = await db.select({ status: nfseDocumentEvents.status, lastError: nfseDocumentEvents.lastError, number: nfseDocuments.number, environment: nfseDocuments.environment, pedido: sales.orderCode })
        .from(nfseDocumentEvents)
        .innerJoin(nfseDocuments, and(eq(nfseDocuments.companyId, nfseDocumentEvents.companyId), eq(nfseDocuments.id, nfseDocumentEvents.documentId)))
        .innerJoin(nfseDps, and(eq(nfseDps.companyId, nfseDocuments.companyId), eq(nfseDps.id, nfseDocuments.dpsId)))
        .innerJoin(sales, and(eq(sales.companyId, nfseDps.companyId), eq(sales.id, nfseDps.sourceSaleId)))
        .where(and(eq(nfseDocumentEvents.companyId, row.companyId), eq(nfseDocumentEvents.id, row.documentEventId!))).limit(1);
      const outcome = cancellationOutcome(event.status, event.lastError);
      return { final: outcome.final, notes: [], facts: { kind: 'CANCELLATION', pedido: event.pedido, empresa: '', environment: asNfseEnvironment(event.environment), number: event.number, rejected: outcome.rejected, reason: outcome.message } };
    }
    const [emission] = await db.select({ pedido: sales.orderCode, environment: nfseEmissionRequests.environment, substitutesDocumentId: nfseEmissionRequests.substitutesDocumentId })
      .from(nfseEmissionRequests).innerJoin(sales, and(eq(sales.companyId, nfseEmissionRequests.companyId), eq(sales.id, nfseEmissionRequests.saleId)))
      .where(and(eq(nfseEmissionRequests.companyId, row.companyId), eq(nfseEmissionRequests.id, row.emissionRequestId!))).limit(1);
    const outcome = emissionOutcome(await db.select({ status: nfseDps.status, lastError: nfseDps.lastError }).from(nfseDps)
      .where(and(eq(nfseDps.companyId, row.companyId), eq(nfseDps.emissionId, row.emissionRequestId!))));
    const notes = outcome.final ? await emissionDocuments(db, row.companyId, row.emissionRequestId!) : [];
    const [original] = emission.substitutesDocumentId ? await db.select({ number: nfseDocuments.number }).from(nfseDocuments)
      .where(and(eq(nfseDocuments.companyId, row.companyId), eq(nfseDocuments.id, emission.substitutesDocumentId))).limit(1) : [];
    return { final: outcome.final, notes, facts: { kind: row.kind as 'ISSUE' | 'SUBSTITUTION', pedido: emission.pedido, empresa: '', environment: asNfseEnvironment(emission.environment),
      authorized: notes.map((note) => note.number), rejected: outcome.rejected, reason: outcome.message, original: original?.number ?? null } };
  }

  /** D22: depois do aviso de espera, ele; senão, a resposta da confirmação; sem ela, espera até 60 s da criação e segue sem predecessor. */
  private async predecessor(row: Followup, decision: FollowupDecision, now: Date): Promise<string | null | 'WAIT'> {
    const waiting = `nero-nfse:${row.id}:waiting`;
    const reply = `nero-action:${row.assistantActionId}:${row.originInboxEventId}`;
    const found = new Set((await this.database.db.select({ key: whatsappOutboundMessages.logicalKey }).from(whatsappOutboundMessages)
      .where(inArray(whatsappOutboundMessages.logicalKey, [waiting, reply]))).map((item) => item.key));
    if (decision !== 'WAITING' && found.has(waiting)) return waiting;
    if (found.has(reply)) return reply;
    return now.getTime() - row.createdAt.getTime() < WAIT_MS ? 'WAIT' : null;
  }

  /** RN26: vínculo ativo, empresa vinculada e `sales.access`, com a autoridade da execução da própria ação. */
  private async access(row: Followup): Promise<ExecutionContext | null> {
    const db = this.database.db;
    const [link] = await db.select({ id: whatsappLinks.id }).from(whatsappLinks)
      .where(and(eq(whatsappLinks.id, row.linkId), eq(whatsappLinks.userId, row.userId), eq(whatsappLinks.status, 'ACTIVE'))).limit(1);
    const [companyLink] = await db.select({ id: whatsappLinkCompanies.id }).from(whatsappLinkCompanies)
      .where(and(eq(whatsappLinkCompanies.id, row.companyLinkId), eq(whatsappLinkCompanies.linkId, row.linkId), eq(whatsappLinkCompanies.companyId, row.companyId), eq(whatsappLinkCompanies.status, 'ACTIVE'))).limit(1);
    // R25 (Spec RLS 01): nome da empresa da linha do acompanhamento, no contexto do usuário dela (origem: linha lida).
    const [company] = await runWithContext({ kind: 'user', userId: row.userId, companyIds: [row.companyId] }, () =>
      db.select({ tradeName: companies.tradeName }).from(companies).where(eq(companies.id, row.companyId)).limit(1));
    const [action] = await db.select({ runId: assistantActions.assistantRunId }).from(assistantActions).where(eq(assistantActions.id, row.assistantActionId)).limit(1);
    if (!link || !companyLink || !company || !action?.runId) return null;
    const ctx = await loadExecutionContext(db, { channel: 'WHATSAPP', confirmation: 'TEXT', userId: row.userId, companyId: row.companyId, companyLinkId: row.companyLinkId,
      companyName: company.tradeName.trim(), linkId: row.linkId, conversationId: row.conversationId, runId: action.runId });
    return ctx && can(ctx.actor, 'sales.access') ? ctx : null;
  }

  /**
   * Trava a linha (SKIP LOCKED), confere PENDING, enfileira e grava o estado no mesmo commit (RN27 incluída). Outro varredor que chegue
   * junto não acha a linha; a logicalKey única é a última barreira. Staging órfão de quem perdeu a corrida: limpeza de staging existente.
   */
  private async close(row: Followup, now: Date, update: Partial<Followup>, message: { decision: FollowupDecision; text: string; uploaded: UploadedDocument | null; fileName: string; predecessor: string | null; caption: string; origin: { connectionId: string; senderId: string; chatId: string | null } } | null) {
    return this.database.db.transaction(async (tx) => {
      const [locked] = await tx.select().from(neroNfseFollowups).where(and(eq(neroNfseFollowups.id, row.id), eq(neroNfseFollowups.status, 'PENDING')))
        .limit(1).for('update', { skipLocked: true });
      if (!locked || (message?.decision === 'WAITING' && locked.waitingNoticeAt)) return false;
      let outboundId: string | null = null;
      if (message) {
        // Ativação vigente e prazo contado do enfileiramento (originAt nulo): o aviso não herda a idade da entrada de origem.
        const address = { connectionId: message.origin.connectionId, recipientId: message.origin.senderId, chatId: message.origin.chatId, originAt: null, linkId: row.linkId,
          companyId: row.companyId, companyLinkId: row.companyLinkId, conversationId: row.conversationId,
          ...(message.predecessor ? { predecessorLogicalKey: message.predecessor } : {}) };
        const key = `nero-nfse:${row.id}:${message.decision === 'FINAL' ? 'final' : message.decision === 'WAITING' ? 'waiting' : 'expired'}`;
        if (message.uploaded && message.text.length <= CAPTION_MAX) {
          outboundId = await this.outbound.enqueueDocument({ ...address, body: message.text, logicalKey: key, document: { ...message.uploaded, fileName: message.fileName } }, tx);
        } else {
          outboundId = await this.outbound.enqueueText({ ...address, body: message.text, logicalKey: key }, tx);
          if (message.uploaded) {
            await this.outbound.enqueueDocument({ ...address, predecessorLogicalKey: key, body: message.caption, logicalKey: `${key}:pdf`, document: { ...message.uploaded, fileName: message.fileName } }, tx);
          }
        }
      }
      await tx.update(neroNfseFollowups).set(update).where(and(eq(neroNfseFollowups.id, row.id), eq(neroNfseFollowups.status, 'PENDING')));
      if (message && outboundId) {
        const [conversation] = await tx.select({ status: neroConversations.status }).from(neroConversations).where(eq(neroConversations.id, row.conversationId)).limit(1);
        if (conversation && conversation.status !== 'CLOSED') {
          await this.conversations.append(row.conversationId, [{ role: 'ASSISTANT', content: message.text, source: 'SYSTEM', outboundMessageId: outboundId }], tx);
        }
      }
      this.logger.log({ event: 'nero_nfse_followup_closed', followupId: row.id, companyId: row.companyId, kind: row.kind, decision: message?.decision ?? update.outcome,
        outcome: update.outcome ?? null, attached: Boolean(message?.uploaded), sent: Boolean(outboundId) });
      return Boolean(outboundId);
    });
  }
}
