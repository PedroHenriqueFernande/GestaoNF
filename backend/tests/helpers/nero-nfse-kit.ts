// Ambiente do Nero NFS-e: canal WAHA real (conexão, vínculo, empresa vinculada, conversa e entrada de origem), serviços fiscais reais
// sobre o banco isolado e registro só com as ferramentas usadas. O transporte não existe: as saídas ficam na fila.
import { eq } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import * as s from '@gestaonf/database/schema';
import { ActionService } from '../../src/assistant/actions/action.service.js';
import { ConversationService } from '../../src/assistant/conversation.service.js';
import type { NeroDocumentDelivery } from '../../src/assistant/documents/document-delivery.js';
import { loadExecutionContext, type ExecutionContext } from '../../src/assistant/execution-context.js';
import { ToolRegistry } from '../../src/assistant/tools/registry.js';
import { createSaleOperation } from '../../src/assistant/tools/sale-operations.js';
import { editSaleOperation } from '../../src/assistant/tools/sale-edit-operation.js';
import { createNfseFileTool } from '../../src/assistant/tools/nfse-tools.js';
import { cancelNfseOperation, correctNfseOperation, emitNfseOperation } from '../../src/assistant/tools/nfse-operations.js';
import { WhatsAppOutboundService } from '../../src/whatsapp/whatsapp-outbound.service.js';
import { fiscalServices, inJob, salesService, sefinStub, type NationalCall, type SefinRequest, type TestDb, type World } from '../nfse-fixtures.js';
import { adminContextDatabaseOf } from './crm-test-env.js';
import { RecordingDelivery } from './nero-xml-kit.js';

const digits = (size: number) => Array.from({ length: size }, () => Math.floor(Math.random() * 10)).join('');

/** Conexão WAHA ativa, vínculo do titular, empresa vinculada, conversa aberta com a empresa no escopo, entrada de origem e execução. */
export async function wahaChannel(db: TestDb, world: World) {
  const sender = `5511${digits(9)}`;
  // A conexão da plataforma é única por ambiente (whatsapp_connections_platform_activation_uq): todos os testes do banco reaproveitam a mesma.
  const [existing] = await db.select().from(s.whatsappConnections).limit(1);
  const connection = existing ?? (await db.insert(s.whatsappConnections).values({ provider: 'WAHA', wahaSession: `s${digits(8)}`, wahaAccountId: `55${digits(11)}@c.us`,
    displayPhoneNumber: `55${digits(11)}`, status: 'ACTIVE', graphApiVersion: null, activationId: randomUUID(), activatedAt: new Date() }).returning())[0];
  const activationId = connection.activationId!;
  const [link] = await db.insert(s.whatsappLinks).values({ connectionId: connection.id, userId: world.owner, senderId: sender, phoneE164: `+${sender}` }).returning();
  const [challenge] = await db.insert(s.whatsappLinkChallenges).values({ connectionId: connection.id, userId: world.owner, companyId: world.company,
    tokenHash: randomUUID().replace(/-/g, '').padEnd(64, '0'), status: 'CONFIRMED', candidateSenderId: sender, expiresAt: new Date(Date.now() + 600_000), confirmedAt: new Date() }).returning();
  const [companyLink] = await db.insert(s.whatsappLinkCompanies).values({ linkId: link.id, connectionId: connection.id, userId: world.owner, companyId: world.company, challengeId: challenge.id }).returning();
  const [conversation] = await db.insert(s.neroConversations).values({ linkId: link.id, userId: world.owner, status: 'ACTIVE', companyScope: [companyLink.id], activationId }).returning();
  const [inbox] = await db.insert(s.whatsappInboxEvents).values({ connectionId: connection.id, providerMessageId: randomUUID(), senderId: sender, chatId: `${sender}@c.us`,
    activationId, eventType: 'MESSAGE', messageType: 'text', messageText: 'sim', payload: {} }).returning();
  const [run] = await db.insert(s.assistantRuns).values({ inboxEventId: inbox.id, linkId: link.id, companyId: world.company, userId: world.owner, model: 'test' }).returning();
  return { connectionId: connection.id, activationId, sender, senderId: sender, chatId: `${sender}@c.us`, linkId: link.id, companyLinkId: companyLink.id, conversationId: conversation.id, inboxEventId: inbox.id, runId: run.id };
}
export type WahaChannel = Awaited<ReturnType<typeof wahaChannel>>;

export async function nfseNero(db: TestDb, world: World, options: { call?: NationalCall; delivery?: NeroDocumentDelivery } = {}) {
  const calls: SefinRequest[] = [];
  const fiscal = fiscalServices(db, world, options.call ?? sefinStub(calls));
  const sales = salesService(db);
  const delivery = options.delivery ?? new RecordingDelivery();
  const outbound = new WhatsAppOutboundService(fiscal.database);
  const conversations = new ConversationService(fiscal.database);
  const registry = new ToolRegistry()
    .registerRead(createNfseFileTool(fiscal.database, delivery))
    .registerWrite(createSaleOperation(sales))
    .registerWrite(editSaleOperation(sales))
    .registerWrite(emitNfseOperation(fiscal.issuance))
    .registerWrite(correctNfseOperation(fiscal.actions))
    .registerWrite(cancelNfseOperation(fiscal.actions));
  const actions = new ActionService(fiscal.database, registry);
  const channel = await wahaChannel(db, world);
  /** Contexto da empresa; por padrão com `replyTo` (confirmação WAHA). */
  const context = async (userId = world.owner, opts: { replyTo?: boolean } = {}): Promise<ExecutionContext> => {
    const ctx = await loadExecutionContext(adminContextDatabaseOf(db).db, { channel: 'WHATSAPP', confirmation: 'TEXT', userId, companyId: world.company, companyLinkId: channel.companyLinkId,
      companyName: 'Empresa Teste', linkId: channel.linkId, conversationId: channel.conversationId, runId: channel.runId });
    if (!ctx) throw new Error('Usuário sem acesso à empresa do contexto');
    return opts.replyTo === false ? ctx : { ...ctx, replyTo: { inboxEventId: channel.inboxEventId } };
  };
  /** Processa as DPS da solicitação contra a SEFIN simulada (autoriza por padrão). */
  const authorize = async (emissionId: string) => {
    for (const dps of await db.select().from(s.nfseDps).where(eq(s.nfseDps.emissionId, emissionId))) await inJob(world.company, () => fiscal.processor.process(world.company, dps.id));
  };
  const read = (ctx: ExecutionContext, name: string) => {
    const tool = registry.readTools(ctx).find((item) => item.name === name);
    if (!tool) throw new Error(`Ferramenta ${name} indisponível neste contexto`);
    return (args: unknown) => tool.run(ctx, args);
  };
  return { fiscal, sales, delivery, outbound, conversations, registry, actions, channel, context, authorize, read, calls };
}
export type NfseNero = Awaited<ReturnType<typeof nfseNero>>;
