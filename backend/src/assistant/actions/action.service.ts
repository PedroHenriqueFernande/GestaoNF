// backend/src/assistant/actions/action.service.ts
import { BadRequestException, ConflictException, ForbiddenException, Inject, Injectable, Logger } from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';
import { assistantActions, neroConversations, whatsappOutboundMessages, type NeroProposedOperation } from '@gestaonf/database/schema';
import { and, asc, desc, eq, gt, inArray, isNull, like, not, sql } from 'drizzle-orm';
import { z } from 'zod';
import { derivedKey } from '../../common/derived-key.js';
import { DatabaseService } from '../../database/database.module.js';
import { runWithContext, type TenantContext } from '../../database/tenant-context.js';
import type { DbExecutor } from '../db-types.js';
import { tenantContextOf, type ExecutionContext } from '../execution-context.js';
import { FileUnavailableError } from '../media/received-media.service.js';
import { ToolRegistry } from '../tools/registry.js';
import type { OperationLog, OperationResult } from '../tools/types.js';
import { VERSION_CONFLICT_MESSAGE } from '../tools/write-support.js';
import { buildSummary } from './action-summary.js';
import { lockCompanyForFiscalWork } from '../../fiscal/company-fiscal-lock.js';
import { environmentViolation, fiscalBatchViolation, proposalQuestion } from '../tools/nfse-batch.js';
import { translateError, type FailureCause } from './error-translator.js';
import { assertPolicy, BillingRequiredException, CompanyReadOnlyException, LOCKED_COLLABORATOR_MESSAGE, LOCKED_OWNER_MESSAGE, readOnlyNeroMessage, toolPolicy } from '../../permissions/actor.js';
import { requireMembershipPolicy } from '../../permissions/permission-resolver.js';
import { messageKeyId } from '../../whatsapp/waha.client.js';

export type ProposedOperation = NeroProposedOperation;
/** Onde uma decisão WAHA vale: conexão, geração, destinatário, vínculo, conversa, empresas elegíveis do turno e usuário. */
export type DecisionScope = { connectionId: string; activationId: string; linkId: string; recipientId: string; conversationId: string; companyIds: string[]; userId: string };
export type TypedDecisionCheck = 'OK' | 'NOT_PENDING' | 'NOT_SEEN' | 'NOT_LAST' | 'QUOTE_MISMATCH';
export type ProposeResult = { ok: true; actionId: string; summary: string } | { ok: false; cause: FailureCause };
export type ConfirmResult =
  /** `followups`: só presente quando verdadeiro; a confirmação WAHA criou acompanhamento fiscal e a resposta promete o aviso (9.2). */
  | { status: 'EXECUTED'; labels: string[]; followups?: true }
  | { status: 'ALREADY_EXECUTED'; labels: string[] }
  /** `fixedReply`: a causa é um aviso pronto para o usuário (arquivo indisponível), sem passar pelo modelo. */
  | { status: 'FAILED' | 'RETRYABLE'; cause: FailureCause; fixedReply?: true }
  /** Spec Planos 11.5: a empresa ficou só leitura entre a pergunta e a resposta. Nada foi executado; `message` é o aviso da RN-25. */
  | { status: 'COMPANY_READ_ONLY'; message: string }
  | { status: 'NOT_PENDING'; current: string };

const MAX_OPERATIONS = 10;
const batchFailure = (message: string): FailureCause => ({ kind: 'VALIDATION', operationIndex: null, operation: null, message, fields: [] });
const ttlMinutes = () => { const value = Number(process.env.NERO_ACTION_TTL_MIN ?? '10'); return Number.isFinite(value) && value > 0 ? value : 10; };
const isUuid = (value: string) => z.uuid().safeParse(value).success;

class RollbackSignal extends Error {}
class OperationError extends Error {
  constructor(readonly index: number, readonly tool: string, readonly original: unknown) { super('Falha na operação', { cause: original }); }
}

/** UUID determinístico por ação e operação: chave de idempotência para os serviços de domínio. */
export function operationKey(actionId: string, index: number) {
  return derivedKey(`${actionId}:${index}`);
}

function resolveRefs(value: unknown, results: { entityId: string | null }[]): unknown {
  if (Array.isArray(value)) return value.map((item) => resolveRefs(item, results));
  if (value && typeof value === 'object') {
    const keys = Object.keys(value);
    if (keys.length === 1 && keys[0] === '$ref') {
      const index = (value as { $ref: unknown }).$ref;
      const entityId = typeof index === 'number' ? results[index]?.entityId : null;
      if (!entityId) throw new BadRequestException('Referência a uma operação anterior inválida');
      return entityId;
    }
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, resolveRefs(item, results)]));
  }
  return value;
}

const failureOf = (error: unknown) => error instanceof OperationError ? translateError(error.original, error.index, error.tool) : translateError(error, null, null);
type OperationVersion = { entityId: string; updatedAt: string } | null;

@Injectable()
export class ActionService {
  private readonly logger = new Logger(ActionService.name);

  constructor(
    @Inject(DatabaseService) private readonly database: DatabaseService,
    @Inject(ToolRegistry) private readonly registry: ToolRegistry,
  ) {}

  private async runOperations(tx: DbExecutor, ctx: ExecutionContext, operations: ProposedOperation[], actionId: string, dryRun: boolean,
    versions?: OperationVersion[], confirmationKeys?: unknown[]) {
    const results: OperationResult[] = [];
    const touched = new Set<string>();
    // D23: lote com operação fiscal trava a empresa antes da primeira operação (ensaio e confirmação), na ordem do site.
    if (operations.some((operation) => this.registry.write(operation.tool)?.lockCompanyFirst)) await lockCompanyForFiscalWork(tx, ctx.companyId);
    for (const [index, operation] of operations.entries()) {
      const handler = this.registry.write(operation.tool);
      try {
        if (!handler) throw new ForbiddenException('Operação não permitida para o seu usuário');
        assertPolicy(ctx.actor, toolPolicy(handler.permission), `tool:${handler.name}`);
        const args = handler.schema.parse(resolveRefs(operation.args, results));
        let expectedVersion: string | undefined;
        // A chave é calculada uma única vez, dos argumentos, e é a mesma gravada na proposta e conferida na confirmação.
        const key = handler.versionKey?.(args) ?? (args as { id?: string }).id;
        if (!dryRun && handler.requiresVersion && !touched.has(`${handler.versionScope}:${key}`)) {
          const version = versions?.[index];
          if (!key || !version || version.entityId !== key || typeof version.updatedAt !== 'string') throw new ConflictException(VERSION_CONFLICT_MESSAGE);
          expectedVersion = version.updatedAt;
        }
        const result = await handler.execute(tx, ctx, args, { idempotencyKey: operationKey(actionId, index), dryRun, expectedVersion, actionId });
        if (!dryRun && (result.confirmationKey ?? null) !== (confirmationKeys?.[index] ?? null)) {
          throw new ConflictException('O resultado desta operação mudou desde o resumo. Peça uma nova proposta para conferir antes de confirmar.');
        }
        results.push({ ...result, versionKey: key ?? result.versionKey });
        const touchedKey = key ?? result.versionKey ?? result.entityId;
        if (handler.versionScope && touchedKey) touched.add(`${handler.versionScope}:${touchedKey}`);
      } catch (error) {
        throw new OperationError(index, operation.tool, error);
      }
    }
    return results;
  }

  /** Spec RLS 01, R15: com operação `accountScope` e ator titular (origem R4b), a ação ganha a contratação no contexto; senão, só a empresa. */
  private contextFor(ctx: ExecutionContext, operations: readonly { tool: string }[]): TenantContext {
    const base = tenantContextOf(ctx);
    const accountScope = ctx.actor.accountOwner && operations.some((operation) => this.registry.write(operation.tool)?.accountScope);
    return accountScope ? { ...base, accountIds: [ctx.actor.accountId] } : base;
  }

  /** R17 (00) e R15 (01): o ensaio, a gravação da proposta e o `beforeConfirm` rodam sob o contexto da execução. */
  propose(ctx: ExecutionContext, operations: ProposedOperation[]): Promise<ProposeResult> {
    return runWithContext(this.contextFor(ctx, operations), () => this.proposeInContext(ctx, operations));
  }

  private async proposeInContext(ctx: ExecutionContext, operations: ProposedOperation[]): Promise<ProposeResult> {
    // Spec Planos 11.5: o catálogo do turno é a união das empresas; a proposta para empresa só leitura é recusada aqui.
    if (ctx.actor.access === 'READ_ONLY') return { ok: false, cause: { kind: 'FORBIDDEN', operationIndex: null, operation: null, message: readOnlyNeroMessage(ctx.companyName), fields: [] } };
    if (!operations.length || operations.length > MAX_OPERATIONS) {
      return { ok: false, cause: { kind: 'VALIDATION', operationIndex: null, operation: null, message: `Envie de 1 a ${MAX_OPERATIONS} operações por confirmação`, fields: [] } };
    }
    // RN15 a RN17: composição do lote fiscal, antes de qualquer ensaio (nada é reservado nem travado).
    const batch = fiscalBatchViolation(operations);
    if (batch) return { ok: false, cause: batchFailure(batch) };
    let dryResults: OperationResult[] = [];
    try {
      await this.database.db.transaction(async (tx) => {
        dryResults = await this.runOperations(tx, ctx, operations, randomUUID(), true);
        throw new RollbackSignal();
      });
    } catch (error) {
      if (!(error instanceof RollbackSignal)) return { ok: false, cause: failureOf(error) };
    }
    // RN18: o ambiente de cada operação fiscal só é conhecido depois do ensaio.
    const environments = environmentViolation(dryResults);
    if (environments) return { ok: false, cause: batchFailure(environments) };
    const labels = dryResults.map((result) => result.label);
    const lines = operations.map((operation, index) => dryResults[index]?.summary ?? this.registry.write(operation.tool)!.summarize(operation.args, labels));
    const summary = buildSummary(ctx.companyName, lines, ttlMinutes(), ctx.confirmation === 'TEXT' ? 'TEXT' : 'BUTTONS', proposalQuestion(dryResults));
    if (summary.length > 1024) {
      return { ok: false, cause: { kind: 'VALIDATION', operationIndex: null, operation: null, message: 'O resumo ficou grande demais para uma confirmação. Divida em partes menores.', fields: [] } };
    }
    const operationConfirmationKeys = dryResults.map((result) => result.confirmationKey ?? null);
    const now = new Date();
    const actionId = await this.database.db.transaction(async (tx) => {
      // Serializa propostas concorrentes da mesma conversa (o índice único parcial é a garantia final).
      await tx.select({ id: neroConversations.id }).from(neroConversations).where(eq(neroConversations.id, ctx.conversationId)).for('update');
      // Uma proposta nova substitui só a pendente da mesma empresa (Spec D7).
      await tx.update(assistantActions).set({ status: 'SUPERSEDED', updatedAt: now })
        .where(and(eq(assistantActions.conversationId, ctx.conversationId), eq(assistantActions.companyId, ctx.companyId), eq(assistantActions.status, 'AWAITING_CONFIRMATION')));
      const [action] = await tx.insert(assistantActions).values({
        assistantRunId: ctx.runId, companyId: ctx.companyId, userId: ctx.userId, conversationId: ctx.conversationId,
        toolName: 'propor_operacoes', riskLevel: 'WRITE', status: 'AWAITING_CONFIRMATION',
        // Metadados calculados pelo servidor, separados dos argumentos controlados pelo modelo.
        arguments: {
          operations,
          operationVersions: dryResults.map((result): OperationVersion => (result.versionKey ?? result.entityId) && result.version ? { entityId: (result.versionKey ?? result.entityId)!, updatedAt: result.version } : null),
          ...(operationConfirmationKeys.some((key) => key !== null) ? { operationConfirmationKeys } : {}),
        }, operations, summaryText: summary,
        summaryHash: createHash('sha256').update(JSON.stringify(operations)).digest('hex'),
        confirmationExpiresAt: new Date(now.getTime() + ttlMinutes() * 60_000),
      }).returning({ id: assistantActions.id });
      return action.id;
    });
    return { ok: true, actionId, summary };
  }

  /** Propostas pendentes da conversa, da mais antiga à mais nova (uma por empresa); as vencidas expiram aqui. */
  async pendingAll(conversationId: string) {
    const rows = await this.database.db.select().from(assistantActions)
      .where(and(eq(assistantActions.conversationId, conversationId), eq(assistantActions.status, 'AWAITING_CONFIRMATION')))
      .orderBy(asc(assistantActions.createdAt), asc(assistantActions.id));
    const now = new Date();
    const expired = rows.filter((action) => action.confirmationExpiresAt && action.confirmationExpiresAt <= now);
    if (expired.length) {
      await this.database.db.update(assistantActions).set({ status: 'EXPIRED', updatedAt: now })
        .where(and(inArray(assistantActions.id, expired.map((action) => action.id)), eq(assistantActions.status, 'AWAITING_CONFIRMATION')));
    }
    return rows.filter((action) => !expired.includes(action));
  }

  /** Empresa da proposta, lida da própria ação (da conversa e do usuário). Outra conversa, outro usuário ou id inválido: nulo. */
  async companyOf(actionId: string, conversationId: string, userId: string) {
    if (!isUuid(actionId)) return null;
    const [action] = await this.database.db.select({ companyId: assistantActions.companyId }).from(assistantActions)
      .where(and(eq(assistantActions.id, actionId), eq(assistantActions.conversationId, conversationId), eq(assistantActions.userId, userId))).limit(1);
    return action?.companyId ?? null;
  }

  /** Última proposta da conversa em qualquer estado (para explicar que ela expirou ou foi substituída). */
  async latest(conversationId: string) {
    const [action] = await this.database.db.select().from(assistantActions)
      .where(eq(assistantActions.conversationId, conversationId)).orderBy(desc(assistantActions.createdAt)).limit(1);
    return action ?? null;
  }

  /**
   * Spec Correções D9: a última proposta (só `propor_operacoes`, nunca as leituras) desta conversa, empresas e usuário, e se
   * o último commit de saídas ao destinatário nesta conversa é o eco da decisão dela: a resposta da confirmação (EXECUTED,
   * chave `nero-action:<id>:`) ou uma apresentação dela já vencida (EXPIRED, ou ainda AWAITING com o prazo esgotado).
   * Fora disso, null.
   */
  async lastDecisionEcho(scope: DecisionScope): Promise<{ status: 'EXECUTED' | 'EXPIRED'; actionId: string; companyId: string } | null> {
    if (!scope.companyIds.length) return null;
    const db = this.database.db, m = whatsappOutboundMessages;
    const [proposal] = await db.select({ id: assistantActions.id, status: assistantActions.status, companyId: assistantActions.companyId, expiresAt: assistantActions.confirmationExpiresAt })
      .from(assistantActions)
      .where(and(eq(assistantActions.conversationId, scope.conversationId), eq(assistantActions.toolName, 'propor_operacoes'),
        inArray(assistantActions.companyId, scope.companyIds), eq(assistantActions.userId, scope.userId)))
      .orderBy(desc(assistantActions.createdAt), desc(assistantActions.id)).limit(1);
    if (!proposal) return null;
    // Vencida mesmo sem ter passado por pendingAll (quem marca EXPIRED): não depende da ordem das chamadas.
    const lapsed = proposal.status === 'EXPIRED'
      || (proposal.status === 'AWAITING_CONFIRMATION' && proposal.expiresAt !== null && proposal.expiresAt <= new Date());
    if (proposal.status !== 'EXECUTED' && !lapsed) return null;
    const ofConversation = and(eq(m.connectionId, scope.connectionId), eq(m.recipientId, scope.recipientId), eq(m.conversationId, scope.conversationId));
    // Último commit: linhas da mesma transação têm o mesmo created_at (now()) e a ordem de entrega fica nos predecessores do
    // outbox, não na tabela. O máximo é comparado no banco (microssegundos), como o anchorTime de typedDecisionCheck. Sem desempate por id.
    const lastCommit = sql`(select max(${m.createdAt}) from ${m} where ${ofConversation})`;
    const rows = await db.select({ logicalKey: m.logicalKey, assistantActionId: m.assistantActionId }).from(m)
      .where(and(ofConversation, sql`${m.createdAt} = ${lastCommit}`));
    const echo = { actionId: proposal.id, companyId: proposal.companyId };
    if (proposal.status === 'EXECUTED' && rows.some((row) => row.logicalKey.startsWith(`nero-action:${proposal.id}:`))) return { status: 'EXECUTED', ...echo };
    if (lapsed && rows.some((row) => row.assistantActionId === proposal.id)) return { status: 'EXPIRED', ...echo };
    return null;
  }

  /** `unexpired` (comandos WAHA): a atualização só vale com a proposta pendente E dentro do prazo, na mesma instrução. */
  private async closePending(status: 'REJECTED' | 'SUPERSEDED', actionId: string, conversationId: string, userId: string, unexpired = false) {
    if (!isUuid(actionId)) return false;
    const rows = await this.database.db.update(assistantActions).set({ status, updatedAt: new Date() })
      .where(and(eq(assistantActions.id, actionId), eq(assistantActions.conversationId, conversationId), eq(assistantActions.userId, userId), eq(assistantActions.status, 'AWAITING_CONFIRMATION'),
        ...(unexpired ? [gt(assistantActions.confirmationExpiresAt, new Date())] : [])))
      .returning({ id: assistantActions.id });
    return rows.length > 0;
  }

  reject(actionId: string, conversationId: string, userId: string, options: { unexpired?: boolean } = {}) {
    return this.closePending('REJECTED', actionId, conversationId, userId, options.unexpired);
  }

  /** Substitui a proposta pendente (ex.: usuário tocou em Corrigir): ela deixa de poder ser confirmada. */
  supersede(actionId: string, conversationId: string, userId: string, options: { unexpired?: boolean } = {}) {
    return this.closePending('SUPERSEDED', actionId, conversationId, userId, options.unexpired);
  }

  /**
   * Proposta do usuário nesta conversa e empresa identificada pelo hash da referência WAHA. Qualquer divergência de
   * conversa, empresa ou usuário é "não encontrada": a referência de outro contexto não revela nem age.
   */
  async byReference(hash: string, scope: { conversationId: string; companyIds: string[]; userId: string }) {
    if (!scope.companyIds.length) return null;
    const [action] = await this.database.db.select().from(assistantActions)
      .where(and(eq(assistantActions.confirmationTokenHash, hash), eq(assistantActions.conversationId, scope.conversationId),
        inArray(assistantActions.companyId, scope.companyIds), eq(assistantActions.userId, scope.userId))).limit(1);
    return action ?? null;
  }

  /** Trava a proposta pendente e válida até o commit da saída que a apresenta (a confirmação usa FOR UPDATE). */
  async holdPending(tx: Pick<DbExecutor, 'select'>, actionId: string) {
    const [row] = await tx.select({ id: assistantActions.id }).from(assistantActions)
      .where(and(eq(assistantActions.id, actionId), eq(assistantActions.status, 'AWAITING_CONFIRMATION'), gt(assistantActions.confirmationExpiresAt, new Date())))
      .limit(1).for('share');
    return Boolean(row);
  }

  /**
   * Condições da resposta digitada (Spec 5.4 e Correções D3 a D5): proposta pendente e no prazo. Com citação, ela precisa
   * apontar uma apresentação (texto) da mesma ação, enviada antes da mensagem: o resumo da ação é imutável, então vale
   * qualquer apresentação dela. Sem citação, o resumo da apresentação vigente precisa ter sido entregue antes da mensagem e
   * nenhuma outra fala do Nero pode existir depois dele (NOT_LAST).
   */
  async typedDecisionCheck(actionId: string, scope: DecisionScope, inbound: { occurredAt: Date; quote: string | null | undefined }): Promise<TypedDecisionCheck> {
    const db = this.database.db, m = whatsappOutboundMessages;
    if (!scope.companyIds.length) return 'NOT_PENDING';
    const [action] = await db.select({ id: assistantActions.id }).from(assistantActions).where(and(eq(assistantActions.id, actionId),
      eq(assistantActions.conversationId, scope.conversationId), inArray(assistantActions.companyId, scope.companyIds), eq(assistantActions.userId, scope.userId),
      eq(assistantActions.status, 'AWAITING_CONFIRMATION'), gt(assistantActions.confirmationExpiresAt, new Date()))).limit(1);
    if (!action) return 'NOT_PENDING';
    const recipient = and(eq(m.connectionId, scope.connectionId), eq(m.recipientId, scope.recipientId));
    const ofAction = and(recipient, eq(m.assistantActionId, actionId), eq(m.conversationId, scope.conversationId), eq(m.linkId, scope.linkId), eq(m.activationId, scope.activationId));
    const delivered = (row: { status: string; sentAt: Date | null }) => row.sentAt !== null && ['SENT', 'DELIVERED', 'READ'].includes(row.status);
    // O horário do provedor tem precisão de segundo: compara com o envio truncado ao segundo.
    const seenAfter = (sentAt: Date) => inbound.occurredAt.getTime() >= Math.floor(sentAt.getTime() / 1000) * 1000;
    if (inbound.quote !== undefined) {
      const quoted = inbound.quote ? messageKeyId(inbound.quote) : null;
      if (!quoted) return 'QUOTE_MISMATCH';
      const shown = await db.select({ status: m.status, sentAt: m.sentAt, providerMessageId: m.providerMessageId }).from(m)
        .where(and(ofAction, eq(m.messageType, 'TEXT')));
      const match = shown.find((row) => row.providerMessageId !== null && messageKeyId(row.providerMessageId) === quoted);
      if (!match) return 'QUOTE_MISMATCH';
      return delivered(match) && seenAfter(match.sentAt!) ? 'OK' : 'NOT_SEEN';
    }
    // Apresentação vigente: a saída mais recente ligada à proposta e as linhas do mesmo commit (mesmo now() da transação).
    const [anchor] = await db.select({ id: m.id }).from(m).where(ofAction).orderBy(desc(m.createdAt)).limit(1);
    if (!anchor) return 'NOT_SEEN';
    // O horário é comparado no banco (microssegundos): trazê-lo para o JS o truncaria para milissegundos e quebraria a igualdade.
    const anchorTime = sql`(select ${m.createdAt} from ${m} where ${m.id} = ${anchor.id})`;
    const presentation = await db.select({ messageType: m.messageType, status: m.status, sentAt: m.sentAt })
      .from(m).where(and(recipient, eq(m.conversationId, scope.conversationId), eq(m.assistantActionId, actionId), sql`${m.createdAt} = ${anchorTime}`));
    const text = presentation.find((row) => row.messageType === 'TEXT');
    if (!text || !delivered(text) || !seenAfter(text.sentAt!)) return 'NOT_SEEN';
    const [later] = await db.select({ id: m.id }).from(m).where(and(recipient, sql`${m.createdAt} > ${anchorTime}`,
      not(like(m.logicalKey, `nero-action:${actionId}:%`)))).limit(1);
    return later ? 'NOT_LAST' : 'OK';
  }

  /** Executa o lote em uma transação. Clique repetido encontra EXECUTED e não grava de novo. */
  /**
   * Confirma a proposta. Antes da transação, as operações com `beforeConfirm` (arquivo recebido que ainda precisa ser
   * baixado e guardado) rodam fora dela, depois de uma pré-checagem sem trava. Se o resultado não for EXECUTED nem
   * ALREADY_EXECUTED, o que elas guardaram é desfeito.
   */
  async confirm(actionId: string, ctx: ExecutionContext): Promise<ConfirmResult> {
    // As operações gravadas decidem o escopo; o confirmInContext relê a ação sob trava e confere o estado.
    const [stored] = await runWithContext(tenantContextOf(ctx), () =>
      this.database.db.select({ operations: assistantActions.operations }).from(assistantActions).where(eq(assistantActions.id, actionId)).limit(1));
    return runWithContext(this.contextFor(ctx, stored?.operations ?? []), () => this.confirmInContext(actionId, ctx));
  }

  private async confirmInContext(actionId: string, ctx: ExecutionContext): Promise<ConfirmResult> {
    if (!isUuid(actionId)) return { status: 'NOT_PENDING', current: 'NOT_FOUND' };
    const undos: { undo(): Promise<void> }[] = [];
    const [current] = await this.database.db.select({ status: assistantActions.status, operations: assistantActions.operations, expiresAt: assistantActions.confirmationExpiresAt })
      .from(assistantActions).where(and(eq(assistantActions.id, actionId), eq(assistantActions.conversationId, ctx.conversationId),
        eq(assistantActions.userId, ctx.userId), eq(assistantActions.companyId, ctx.companyId))).limit(1);
    if (current?.status === 'AWAITING_CONFIRMATION' && current.expiresAt && current.expiresAt > new Date()) {
      try {
        for (const operation of current.operations ?? []) {
          const handler = this.registry.write(operation.tool);
          if (handler?.beforeConfirm) undos.push(await handler.beforeConfirm(ctx, operation.args));
        }
      } catch (error) {
        await Promise.allSettled(undos.map((item) => item.undo()));
        if (!(error instanceof FileUnavailableError)) throw error;
        const cause: FailureCause = { kind: 'VALIDATION', operationIndex: null, operation: null, message: error.message, fields: [] };
        await this.database.db.update(assistantActions).set({ status: 'FAILED', failure: cause, updatedAt: new Date() })
          .where(and(eq(assistantActions.id, actionId), eq(assistantActions.status, 'AWAITING_CONFIRMATION')));
        return { status: 'FAILED', cause, fixedReply: true };
      }
    }
    const result = await this.confirmInTransaction(actionId, ctx);
    if (result.status !== 'EXECUTED' && result.status !== 'ALREADY_EXECUTED') await Promise.allSettled(undos.map((item) => item.undo()));
    return result;
  }

  private async confirmInTransaction(actionId: string, ctx: ExecutionContext): Promise<ConfirmResult> {
    try {
      const { result, logs } = await this.database.db.transaction(async (tx): Promise<{ result: ConfirmResult; logs: OperationLog[] }> => {
        const [action] = await tx.select().from(assistantActions)
          .where(and(eq(assistantActions.id, actionId), eq(assistantActions.conversationId, ctx.conversationId), eq(assistantActions.userId, ctx.userId), eq(assistantActions.companyId, ctx.companyId)))
          .limit(1).for('update');
        if (!action) return { result: { status: 'NOT_PENDING', current: 'NOT_FOUND' }, logs: [] };
        if (action.status === 'EXECUTED') return { result: { status: 'ALREADY_EXECUTED', labels: ((action.result as { labels?: string[] } | null)?.labels) ?? [] }, logs: [] };
        if (action.status !== 'AWAITING_CONFIRMATION') return { result: { status: 'NOT_PENDING', current: action.status }, logs: [] };
        if (!action.confirmationExpiresAt || action.confirmationExpiresAt <= new Date()) {
          await tx.update(assistantActions).set({ status: 'EXPIRED', updatedAt: new Date() }).where(eq(assistantActions.id, action.id));
          return { result: { status: 'NOT_PENDING', current: 'EXPIRED' }, logs: [] };
        }
        // Spec Planos 11.5: a empresa pode ter bloqueado entre a pergunta e a resposta. Mesma transação da escrita.
        await requireMembershipPolicy(tx, ctx.userId, ctx.companyId, { kind: 'member' }, 'nero:confirm', 'write');
        // Defesa em profundidade: o lote gravado passa de novo pelas regras RN15 a RN17.
        const batch = fiscalBatchViolation(action.operations ?? []);
        if (batch) throw new BadRequestException(batch);
        const storedVersions = action.arguments.operationVersions;
        const storedKeys = action.arguments.operationConfirmationKeys;
        const results = await this.runOperations(tx, ctx, action.operations ?? [], action.id, false,
          Array.isArray(storedVersions) ? storedVersions as OperationVersion[] : undefined,
          Array.isArray(storedKeys) ? storedKeys : undefined);
        const environments = environmentViolation(results);
        if (environments) throw new BadRequestException(environments);
        const followups = Boolean(ctx.replyTo) && results.some((result) => result.fiscal);
        const labels = results.map((result) => result.label);
        const now = new Date();
        await tx.update(assistantActions).set({ status: 'EXECUTED', confirmedAt: now, executedAt: now, result: { labels, entityIds: results.map((result) => result.entityId) }, updatedAt: now })
          .where(eq(assistantActions.id, action.id));
        return { result: { status: 'EXECUTED', labels, ...(followups ? { followups: true as const } : {}) }, logs: results.flatMap((entry) => entry.logs ?? []) };
      });
      for (const log of logs) {
        try {
          this.logger.log({ ...log, actionId });
        } catch {
          // A gravação já foi confirmada e a trilha durável está na ação e no domínio.
        }
      }
      return result;
    } catch (error) {
      if (error instanceof CompanyReadOnlyException || error instanceof BillingRequiredException) return this.refuseBlocked(actionId, ctx, error);
      const cause = failureOf(error);
      // As gravações abaixo são best-effort: com o banco fora, o resultado ainda precisa ser devolvido.
      try {
        if (cause.kind === 'UNEXPECTED') {
          const original = error instanceof OperationError ? error.original : error;
          await this.database.db.update(assistantActions).set({ lastError: original instanceof Error ? original.message : String(original), updatedAt: new Date() })
            .where(and(eq(assistantActions.id, actionId), isNull(assistantActions.redactedAt)));
        } else {
          await this.database.db.update(assistantActions).set({ status: 'FAILED', failure: cause, updatedAt: new Date() })
            .where(and(eq(assistantActions.id, actionId), eq(assistantActions.status, 'AWAITING_CONFIRMATION'), isNull(assistantActions.redactedAt)));
        }
      } catch { /* o erro original já está em cause */ }
      return { status: cause.kind === 'UNEXPECTED' ? 'RETRYABLE' : 'FAILED', cause };
    }
  }

  /** Recusa sem executar (RN-25): a proposta deixa de valer e nada foi gravado. Empresa só leitura cita a empresa; usuário travado, a conta. */
  private async refuseBlocked(actionId: string, ctx: ExecutionContext, error: CompanyReadOnlyException | BillingRequiredException): Promise<ConfirmResult> {
    const message = error instanceof CompanyReadOnlyException ? readOnlyNeroMessage(ctx.companyName)
      : ctx.actor.accountOwner ? LOCKED_OWNER_MESSAGE : LOCKED_COLLABORATOR_MESSAGE;
    const cause: FailureCause = { kind: 'FORBIDDEN', operationIndex: null, operation: null, message, fields: [] };
    // Best-effort, como as demais recusas: o resultado já está decidido.
    try {
      await this.database.db.update(assistantActions).set({ status: 'FAILED', failure: cause, updatedAt: new Date() })
        .where(and(eq(assistantActions.id, actionId), eq(assistantActions.status, 'AWAITING_CONFIRMATION'), isNull(assistantActions.redactedAt)));
    } catch { /* a recusa já está em message */ }
    return { status: 'COMPANY_READ_ONLY', message };
  }
}
