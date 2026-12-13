// Ambiente das ferramentas de XML do Nero (Spec Nero XMLs): serviços reais sobre o banco isolado e registro só com as ferramentas novas.
import { AccountantXmlCandidates } from '../../src/fiscal/accountant-xml-candidates.js';
import type { SystemDatabaseService } from '../../src/database/system-database.service.js';
import { eq } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import * as s from '@gestaonf/database/schema';
import { ActionService, type ProposeResult } from '../../src/assistant/actions/action.service.js';
import { ConversationService } from '../../src/assistant/conversation.service.js';
import { NeroDocumentDelivery, type UploadedDocument } from '../../src/assistant/documents/document-delivery.js';
import type { ExecutionContext } from '../../src/assistant/execution-context.js';
import { ToolRegistry } from '../../src/assistant/tools/registry.js';
import { accountingEmailOperation } from '../../src/assistant/tools/company-operations.js';
import { createXmlWhatsappTool, sendXmlToAccountantOperation } from '../../src/assistant/tools/xml-tools.js';
import { CompaniesService } from '../../src/companies/companies.service.js';
import type { DatabaseService } from '../../src/database/database.module.js';
import { AccountantXmlDeliveryService } from '../../src/fiscal/accountant-xml-delivery.service.js';
import { NfseXmlExportService } from '../../src/fiscal/nfse-xml-export.service.js';
import type { OutboundMimeType } from '../../src/whatsapp/whatsapp-outbound.service.js';
import { emailStack } from '../accountant-xml-fixtures.js';
import type { TestDb } from '../nfse-fixtures.js';
import { createNeroContext } from './nero-test-kit.js';

/** Entrega que só registra o arquivo e o devolve como preparado, sem WAHA. */
export class RecordingDelivery extends NeroDocumentDelivery {
  readonly files: { bytes: Buffer; fileName: string; mimeType: OutboundMimeType }[] = [];
  constructor() { super(undefined as never, undefined as never, undefined as never); }
  override async upload(_ctx: ExecutionContext, file: { bytes: Buffer; fileName: string; mimeType: OutboundMimeType }): Promise<UploadedDocument> {
    this.files.push(file);
    return { kind: 'WAHA_STAGED', stagingId: randomUUID(), mimeType: file.mimeType };
  }
}

export function xmlNero(db: TestDb, options: { emailEnv?: Record<string, string | undefined>; attachmentLimit?: number; delivery?: NeroDocumentDelivery } = {}) {
  const database = { db } as unknown as DatabaseService;
  const stack = emailStack(db, options.emailEnv);
  const exports = new NfseXmlExportService(database);
  const accountantXml = new AccountantXmlDeliveryService(database, exports, stack.emails, stack.provider, new AccountantXmlCandidates(database as unknown as SystemDatabaseService));
  if (options.attachmentLimit) accountantXml.attachmentLimit = options.attachmentLimit;
  const companies = new CompaniesService(database, undefined as never);
  const conversations = new ConversationService(database);
  const recording = new RecordingDelivery();
  const registry = new ToolRegistry()
    .registerRead(createXmlWhatsappTool(exports, options.delivery ?? recording))
    .registerWrite(sendXmlToAccountantOperation(accountantXml))
    .registerWrite(accountingEmailOperation(companies, conversations));
  const actions = new ActionService(database, registry);
  /** Ferramenta de leitura disponível no contexto (falha se o catálogo não a oferecer). */
  const read = (ctx: ExecutionContext, name: string) => {
    const tool = registry.readTools(ctx).find((item) => item.name === name);
    if (!tool) throw new Error(`Ferramenta ${name} indisponível neste contexto`);
    return (args: unknown) => tool.run(ctx, args);
  };
  return { registry, actions, read, delivery: recording, exports, accountantXml, companies, conversations, stack };
}

export const contextFor = (db: TestDb, world: { owner: string; company: string }, userId = world.owner) =>
  createNeroContext(db, { userId, companyId: world.company, companyName: 'Empresa Teste' });

/** Tipo da entrada do WhatsApp que cada origem de fala do usuário tem na produção. */
const ORIGIN_TYPE = { TEXT: 'text', AUDIO: 'audio', MEDIA: 'image', BUTTON: 'interactive' } as const;

/**
 * Fala gravada na conversa (padrão: digitada pelo usuário). Fala do usuário nasce com uma entrada do WhatsApp do tipo da
 * origem, como na produção; fala do Nero ou de ferramenta não tem entrada. `inboxEventId` explícito usa a entrada dada.
 */
export async function say(db: TestDb, ctx: ExecutionContext, content: string, source: 'TEXT' | 'AUDIO' | 'MEDIA' | 'BUTTON' | 'SYSTEM' = 'TEXT', role: 'USER' | 'ASSISTANT' | 'TOOL' = 'USER', inboxEventId: string | null = null) {
  let origin = inboxEventId;
  if (!origin && role === 'USER' && source !== 'SYSTEM') {
    const [link] = await db.select({ connectionId: s.whatsappLinks.connectionId, senderId: s.whatsappLinks.senderId }).from(s.whatsappLinks).where(eq(s.whatsappLinks.id, ctx.linkId));
    const [event] = await db.insert(s.whatsappInboxEvents).values({ connectionId: link.connectionId, providerMessageId: randomUUID(), senderId: link.senderId,
      eventType: 'MESSAGE', messageType: ORIGIN_TYPE[source], messageText: content, payload: {} }).returning({ id: s.whatsappInboxEvents.id });
    origin = event.id;
  }
  await db.insert(s.neroMessages).values({ conversationId: ctx.conversationId, role, source, content, inboxEventId: origin });
}

export function proposed(result: ProposeResult) {
  if (!result.ok) throw new Error(`${result.cause.kind}: ${result.cause.message}`);
  return result;
}
export function refused(result: ProposeResult) {
  if (result.ok) throw new Error(`A proposta deveria falhar, mas gerou: ${result.summary}`);
  return result.cause;
}
