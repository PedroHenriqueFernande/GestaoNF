import { Inject, Injectable, OnModuleInit, ServiceUnavailableException } from '@nestjs/common';
import { assistantActions, neroConversations, whatsappConnections, whatsappLinkChallenges, whatsappLinks, whatsappOutboundMessages, whatsappRequests } from '@gestaonf/database/schema';
import { and, eq, inArray, isNotNull, ne, sql } from 'drizzle-orm';
import { DatabaseService } from '../database/database.module.js';
import { clearWahaStagingForConnection } from './waha-pdf-staging.js';
import { parseWhatsAppProvider, readMetaConfig, readWahaConfig, readWhatsAppConfig, WhatsAppConfigError, whatsappEnvironment, type WhatsAppConfig, type WhatsAppEnvironment, type WhatsAppProvider } from './whatsapp-config.js';

export type ConnectionRow = typeof whatsappConnections.$inferSelect;
/** Conexão de plataforma em operação: provedor, ambiente, identidade e geração batem com a configuração. */
export type ActiveConnection = ConnectionRow & { activationId: string };
export type GenerationState = 'CURRENT' | 'STALE' | 'UNAVAILABLE';

export type CutoverCounts = { outbox: number; inbox: number; outbound: number; sending: number; challenges: number; conversations: number; actions: number; requests: number };
export type CutoverStatus = {
  environment: WhatsAppEnvironment;
  activeProvider: WhatsAppProvider;
  activeConnectionId: string | null;
  active: CutoverCounts | null;
  /** Conexões de plataforma sem geração, mas com trabalho aberto de antes da expansão. */
  legacy: Array<{ connectionId: string; provider: string; counts: CutoverCounts }>;
  sendingTotal: number;
};
export type CutoverRequest = { target: WhatsAppProvider; expectedCurrent: WhatsAppProvider; legacyConnectionIds?: string[]; env?: Record<string, string | undefined> };
export type CutoverResult = { environment: WhatsAppEnvironment; from: WhatsAppProvider; to: WhatsAppProvider; connectionId: string | null; activationId: string | null; closed: CutoverCounts };

export class CutoverError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CutoverError';
  }
}

/** Motivo gravado ao encerrar, sem reatribuir dados, o que pertencia à ativação anterior. */
export const PROVIDER_DEACTIVATED = 'PROVIDER_DEACTIVATED';
const OPEN_REQUESTS = ['AWAITING_COMPANY', 'AWAITING_REPLY', 'READY', 'PROCESSING'];
type Database = Pick<DatabaseService, 'db'>;
type Tx = Parameters<Parameters<DatabaseService['db']['transaction']>[0]>[0];
const emptyCounts = (): CutoverCounts => ({ outbox: 0, inbox: 0, outbound: 0, sending: 0, challenges: 0, conversations: 0, actions: 0, requests: 0 });
function addCounts(into: CutoverCounts, part: CutoverCounts) {
  into.outbox += part.outbox; into.inbox += part.inbox; into.outbound += part.outbound; into.sending += part.sending;
  into.challenges += part.challenges; into.conversations += part.conversations; into.actions += part.actions; into.requests += part.requests;
}
const total = (counts: CutoverCounts) => counts.outbox + counts.inbox + counts.outbound + counts.sending + counts.challenges + counts.conversations + counts.actions + counts.requests;

@Injectable()
export class WhatsAppConnectionService implements OnModuleInit {
  constructor(@Inject(DatabaseService) private readonly database: Database) {}

  /** API e worker falham no boot se o provedor escolhido estiver incompleto. */
  onModuleInit() {
    readWhatsAppConfig();
  }

  /** Seleção efetiva do processo. Falha de configuração chega ao chamador sem segredo. */
  config(): WhatsAppConfig {
    try {
      return readWhatsAppConfig();
    } catch (error) {
      if (error instanceof WhatsAppConfigError) throw new ServiceUnavailableException(error.message);
      throw error;
    }
  }

  /**
   * Conexão de plataforma em operação, ou nulo. `OFF` não consulta o banco. Nada é criado ou ativado aqui:
   * só o corte explícito (`whatsapp-cutover.ts`) grava a ativação.
   */
  async active(): Promise<ActiveConnection | null> {
    const config = this.config();
    if (config.provider === 'OFF') return null;
    const identity = config.provider === 'META'
      ? eq(whatsappConnections.phoneNumberId, config.phoneNumberId)
      : and(eq(whatsappConnections.wahaSession, config.session), eq(whatsappConnections.wahaAccountId, config.accountId));
    const [row] = await this.database.db.select().from(whatsappConnections).where(and(
      eq(whatsappConnections.ownership, 'PLATFORM'), eq(whatsappConnections.environment, config.environment),
      eq(whatsappConnections.provider, config.provider), identity, eq(whatsappConnections.status, 'ACTIVE'), isNotNull(whatsappConnections.activationId),
    )).limit(1);
    return row?.activationId ? { ...row, activationId: row.activationId } : null;
  }

  /**
   * Compara a geração de um item (job, entrada, saída, desafio) com a conexão. Nenhum efeito é aceito só porque
   * o `connectionId` voltou a ser ativo. `STALE` encerra o item. `UNAVAILABLE` (geração vigente, mas fora da
   * seleção deste processo) não deve ser tratado como encerramento permanente.
   */
  async generation(connectionId: string, activationId: string | null): Promise<GenerationState> {
    const [row] = await this.database.db.select({ activationId: whatsappConnections.activationId, status: whatsappConnections.status })
      .from(whatsappConnections).where(eq(whatsappConnections.id, connectionId)).limit(1);
    if (!row || !row.activationId || !activationId || row.activationId !== activationId || row.status !== 'ACTIVE') return 'STALE';
    return (await this.active())?.id === connectionId ? 'CURRENT' : 'UNAVAILABLE';
  }

  // ---------------------------------------------------------------- corte (comando `whatsapp-cutover.ts`)

  private async counts(executor: Pick<DatabaseService['db'], 'execute'>, connectionId: string, legacyOnly: boolean): Promise<CutoverCounts> {
    const legacy = (column: string) => legacyOnly ? sql.raw(` AND ${column} IS NULL`) : sql.raw('');
    const [row] = await executor.execute<Record<keyof CutoverCounts, number>>(sql`
      SELECT
        (SELECT count(*)::int FROM integration_outbox o WHERE o.state IN ('PENDING', 'PUBLISHED') AND (
          (o.topic = 'whatsapp.outbound' AND o.aggregate_id IN (SELECT m.id FROM whatsapp_outbound_messages m WHERE m.connection_id = ${connectionId}${legacy('m.activation_id')}))
          OR (o.topic = 'whatsapp.inbound' AND o.aggregate_id IN (SELECT e.id FROM whatsapp_inbox_events e WHERE e.connection_id = ${connectionId}${legacy('e.activation_id')})))) AS outbox,
        (SELECT count(*)::int FROM whatsapp_inbox_events e WHERE e.connection_id = ${connectionId} AND e.processed_at IS NULL${legacy('e.activation_id')}) AS inbox,
        (SELECT count(*)::int FROM whatsapp_outbound_messages m WHERE m.connection_id = ${connectionId} AND m.status = 'QUEUED'${legacy('m.activation_id')}) AS outbound,
        (SELECT count(*)::int FROM whatsapp_outbound_messages m WHERE m.connection_id = ${connectionId} AND m.status = 'SENDING'${legacy('m.activation_id')}) AS sending,
        (SELECT count(*)::int FROM whatsapp_link_challenges c WHERE c.connection_id = ${connectionId} AND c.status IN ('PENDING', 'CANDIDATE') AND c.expires_at > now()${legacy('c.activation_id')}) AS challenges,
        (SELECT count(*)::int FROM nero_conversations v WHERE v.status <> 'CLOSED' AND v.link_id IN (SELECT l.id FROM whatsapp_links l WHERE l.connection_id = ${connectionId})${legacy('v.activation_id')}) AS conversations,
        (SELECT count(*)::int FROM assistant_actions a WHERE a.status = 'AWAITING_CONFIRMATION' AND a.conversation_id IN (SELECT v.id FROM nero_conversations v WHERE v.link_id IN (SELECT l.id FROM whatsapp_links l WHERE l.connection_id = ${connectionId})${legacy('v.activation_id')})) AS actions,
        (SELECT count(*)::int FROM whatsapp_requests r WHERE r.status IN ('AWAITING_COMPANY', 'AWAITING_REPLY', 'READY', 'PROCESSING') AND r.source_inbox_event_id IN (SELECT e.id FROM whatsapp_inbox_events e WHERE e.connection_id = ${connectionId}${legacy('e.activation_id')})) AS requests`);
    return row;
  }

  private async currentOf(executor: Tx | DatabaseService['db'], environment: WhatsAppEnvironment) {
    const [row] = await executor.select().from(whatsappConnections).where(and(
      eq(whatsappConnections.ownership, 'PLATFORM'), eq(whatsappConnections.environment, environment), isNotNull(whatsappConnections.activationId),
    )).limit(1);
    return row ?? null;
  }

  /** Só lê: ambiente, provedor ativo e pendências. Não altera nada nem chama provedor. */
  async cutoverStatus(environment: WhatsAppEnvironment = whatsappEnvironment()): Promise<CutoverStatus> {
    const db = this.database.db;
    const current = await this.currentOf(db, environment);
    const active = current ? await this.counts(db, current.id, false) : null;
    const platform = await db.select({ id: whatsappConnections.id, provider: whatsappConnections.provider }).from(whatsappConnections)
      .where(and(eq(whatsappConnections.ownership, 'PLATFORM'), eq(whatsappConnections.environment, environment)));
    const legacy: CutoverStatus['legacy'] = [];
    let sendingTotal = 0;
    for (const connection of platform) {
      sendingTotal += (await this.counts(db, connection.id, false)).sending;
      if (connection.id === current?.id) continue;
      const counts = await this.counts(db, connection.id, true);
      if (total(counts) > 0) legacy.push({ connectionId: connection.id, provider: connection.provider, counts });
    }
    return { environment, activeProvider: parseWhatsAppProvider(current?.provider), activeConnectionId: current?.id ?? null, active, legacy, sendingTotal };
  }

  /** Encerra, sem reatribuir, o que está aberto na conexão que deixa de operar. */
  private async closeConnection(tx: Tx, connectionId: string): Promise<CutoverCounts> {
    const closed = await this.counts(tx, connectionId, false);
    const now = sql`now()`;
    const messages = tx.select({ id: whatsappOutboundMessages.id }).from(whatsappOutboundMessages).where(eq(whatsappOutboundMessages.connectionId, connectionId));
    await tx.execute(sql`UPDATE integration_outbox SET state = 'COMPLETED', completed_at = now(), last_error = ${PROVIDER_DEACTIVATED}
      WHERE state IN ('PENDING', 'PUBLISHED') AND (
        (topic = 'whatsapp.outbound' AND aggregate_id IN (SELECT id FROM whatsapp_outbound_messages WHERE connection_id = ${connectionId}))
        OR (topic = 'whatsapp.inbound' AND aggregate_id IN (SELECT id FROM whatsapp_inbox_events WHERE connection_id = ${connectionId})))`);
    await tx.update(whatsappOutboundMessages).set({ status: 'CANCELED', failureReason: PROVIDER_DEACTIVATED, updatedAt: now })
      .where(and(inArray(whatsappOutboundMessages.id, messages), eq(whatsappOutboundMessages.status, 'QUEUED')));
    // PDF preparado da conexão (associado ou órfão): nenhum byte sobrevive ao corte, mesmo de saída já em despacho.
    await clearWahaStagingForConnection(tx, connectionId, 'CUTOVER');
    await tx.execute(sql`UPDATE whatsapp_inbox_events SET processed_at = now(),
      processing_error = CASE WHEN redacted_at IS NULL THEN ${PROVIDER_DEACTIVATED} END
      WHERE connection_id = ${connectionId} AND processed_at IS NULL`);
    await tx.update(whatsappLinkChallenges).set({ status: 'CANCELED', updatedAt: now })
      .where(and(eq(whatsappLinkChallenges.connectionId, connectionId), inArray(whatsappLinkChallenges.status, ['PENDING', 'CANDIDATE'])));
    const links = tx.select({ id: whatsappLinks.id }).from(whatsappLinks).where(eq(whatsappLinks.connectionId, connectionId));
    await tx.update(neroConversations).set({ status: 'CLOSED', closedAt: now, closedReason: 'TRANSPORT_SWITCH', updatedAt: now })
      .where(and(inArray(neroConversations.linkId, links), sql`${neroConversations.status} <> 'CLOSED'`));
    // Toda proposta aguardando confirmação das conversas da conexão perde a validade, inclusive as de conversas já encerradas por outro motivo.
    const ofConnection = tx.select({ id: neroConversations.id }).from(neroConversations).where(inArray(neroConversations.linkId, links));
    await tx.update(assistantActions).set({ status: 'SUPERSEDED', updatedAt: now })
      .where(and(inArray(assistantActions.conversationId, ofConnection), eq(assistantActions.status, 'AWAITING_CONFIRMATION')));
    await tx.update(whatsappRequests).set({ status: 'CANCELED', updatedAt: now })
      .where(and(inArray(whatsappRequests.linkId, links), inArray(whatsappRequests.status, OPEN_REQUESTS)));
    // A marca ativa sai, mas a conexão, os vínculos e suas FKs permanecem para um eventual retorno.
    await tx.update(whatsappConnections).set({ activationId: null, status: 'INACTIVE', updatedAt: now }).where(eq(whatsappConnections.id, connectionId));
    return closed;
  }

  /** Toda conexão de plataforma do ambiente que não é o alvo deixa de ingerir e de operar (INACTIVE, sem geração). */
  private async deactivateOthers(tx: Tx, environment: WhatsAppEnvironment, targetId: string | null) {
    await tx.update(whatsappConnections).set({ activationId: null, status: 'INACTIVE', updatedAt: sql`now()` }).where(and(
      eq(whatsappConnections.ownership, 'PLATFORM'), eq(whatsappConnections.environment, environment),
      targetId ? ne(whatsappConnections.id, targetId) : undefined,
    ));
  }

  /** Cria ou recupera, pela identidade única do alvo, a conexão original e grava uma nova ativação. */
  private async activateTarget(tx: Tx, request: CutoverRequest, environment: WhatsAppEnvironment) {
    const env = request.env ?? process.env;
    const now = sql`now()`;
    if (request.target === 'META') {
      const config = readMetaConfig(env);
      const where = and(eq(whatsappConnections.environment, environment), eq(whatsappConnections.phoneNumberId, config.phoneNumberId));
      const [existing] = await tx.select().from(whatsappConnections).where(where).limit(1).for('no key update');
      const values = {
        metaAppId: config.appId, businessPortfolioId: config.businessPortfolioId, messagingAccountId: config.messagingAccountId,
        whatsappAccountId: config.whatsappAccountId, displayPhoneNumber: config.displayPhoneNumber, graphApiVersion: config.graphApiVersion,
      };
      if (existing && (existing.ownership !== 'PLATFORM' || existing.provider !== 'META')) throw new CutoverError('A identidade configurada pertence a outra conexão');
      if (existing) {
        const [updated] = await tx.update(whatsappConnections).set({ ...values, status: 'ACTIVE', activationId: sql`gen_random_uuid()`, activatedAt: now, updatedAt: now }).where(eq(whatsappConnections.id, existing.id)).returning();
        return updated;
      }
      const [created] = await tx.insert(whatsappConnections).values({ ...values, provider: 'META', ownership: 'PLATFORM', environment, phoneNumberId: config.phoneNumberId, status: 'ACTIVE', activationId: sql`gen_random_uuid()`, activatedAt: now }).returning();
      return created;
    }
    const config = readWahaConfig(env);
    const where = and(eq(whatsappConnections.environment, environment), eq(whatsappConnections.wahaSession, config.session), eq(whatsappConnections.wahaAccountId, config.accountId));
    const [existing] = await tx.select().from(whatsappConnections).where(where).limit(1).for('no key update');
    if (existing && (existing.ownership !== 'PLATFORM' || existing.provider !== 'WAHA')) throw new CutoverError('A identidade configurada pertence a outra conexão');
    if (existing) {
      const [updated] = await tx.update(whatsappConnections).set({ displayPhoneNumber: config.displayPhoneNumber, status: 'ACTIVE', activationId: sql`gen_random_uuid()`, activatedAt: now, updatedAt: now }).where(eq(whatsappConnections.id, existing.id)).returning();
      return updated;
    }
    const [created] = await tx.insert(whatsappConnections).values({
      provider: 'WAHA', ownership: 'PLATFORM', environment, wahaSession: config.session, wahaAccountId: config.accountId,
      displayPhoneNumber: config.displayPhoneNumber, graphApiVersion: null, status: 'ACTIVE', activationId: sql`gen_random_uuid()`, activatedAt: now,
    }).returning();
    return created;
  }

  /**
   * Corte atômico por ambiente. Exige o provedor atual esperado, nenhuma saída em `SENDING` e, na primeira
   * ativação com pendências sem geração, a conexão legada informada. Os processos antigos devem estar parados.
   */
  async activate(request: CutoverRequest): Promise<CutoverResult> {
    const env = request.env ?? process.env;
    const environment = whatsappEnvironment(env);
    return this.database.db.transaction(async (tx) => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${'whatsapp-cutover:' + environment}, 0))`);
      // Serializa com confirmações de vínculo (que seguram a linha da conexão em modo compartilhado).
      await tx.select({ id: whatsappConnections.id }).from(whatsappConnections)
        .where(and(eq(whatsappConnections.ownership, 'PLATFORM'), eq(whatsappConnections.environment, environment))).for('no key update');
      const current = await this.currentOf(tx, environment);
      const currentProvider = parseWhatsAppProvider(current?.provider);
      if (currentProvider !== request.expectedCurrent) throw new CutoverError(`O provedor ativo é ${currentProvider}, não ${request.expectedCurrent}`);
      const requested = [...new Set(request.legacyConnectionIds ?? [])];
      if (requested.length && current) throw new CutoverError('--legacy-connection-id só vale na primeira ativação, sem conexão ativa');

      const platform = await tx.select({ id: whatsappConnections.id, provider: whatsappConnections.provider }).from(whatsappConnections)
        .where(and(eq(whatsappConnections.ownership, 'PLATFORM'), eq(whatsappConnections.environment, environment)));
      // Trava as saídas em andamento antes de contar (ordem: advisory -> conexão -> saída): o claim do worker
      // (QUEUED -> SENDING) ou termina antes e é visto abaixo, ou espera o corte e já encontra a saída CANCELED.
      await tx.execute(sql`SELECT id FROM whatsapp_outbound_messages WHERE status IN ('QUEUED', 'SENDING') AND connection_id IN (
        SELECT id FROM whatsapp_connections WHERE ownership = 'PLATFORM' AND environment = ${environment}) ORDER BY id FOR UPDATE`);
      for (const connection of platform) {
        if ((await this.counts(tx, connection.id, false)).sending > 0) throw new CutoverError('Há saída em SENDING sem desfecho; aguarde a conciliação antes do corte');
      }
      const origins: string[] = current ? [current.id] : [];
      const legacy: Array<{ connectionId: string; counts: CutoverCounts }> = [];
      if (!current) {
        const unknown = requested.filter((id) => !platform.some((connection) => connection.id === id));
        if (unknown.length) throw new CutoverError('--legacy-connection-id não é uma conexão de plataforma deste ambiente');
        for (const connection of platform) {
          const counts = await this.counts(tx, connection.id, true);
          if (total(counts) > 0) legacy.push({ connectionId: connection.id, counts });
        }
        const missing = legacy.filter((item) => !requested.includes(item.connectionId));
        if (missing.length) throw new CutoverError(`Há pendências sem geração em: ${missing.map((item) => item.connectionId).join(', ')}. Informe cada uma com --legacy-connection-id para encerrá-las`);
        origins.push(...requested);
      }

      const closed = emptyCounts();
      for (const id of origins) {
        const part = await this.closeConnection(tx, id);
        addCounts(closed, part);
      }
      if (request.target === 'OFF') {
        await this.deactivateOthers(tx, environment, null);
        return { environment, from: currentProvider, to: 'OFF' as const, connectionId: null, activationId: null, closed };
      }
      const target = await this.activateTarget(tx, request, environment);
      if (current && target.id === current.id) throw new CutoverError('O alvo já é a conexão ativa');
      await this.deactivateOthers(tx, environment, target.id);
      return { environment, from: currentProvider, to: request.target, connectionId: target.id, activationId: target.activationId, closed };
    });
  }
}
