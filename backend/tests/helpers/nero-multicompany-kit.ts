import 'reflect-metadata';
import { Module } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { and, asc, eq, ne } from 'drizzle-orm';
import { PDFDocument } from 'pdf-lib';
import { vi } from 'vitest';
import * as s from '@gestaonf/database/schema';
import { ActionService } from '../../src/assistant/actions/action.service.js';
import { AgentOrchestrator } from '../../src/assistant/agent-orchestrator.service.js';
import { ConversationService } from '../../src/assistant/conversation.service.js';
import { NeroDocumentDelivery } from '../../src/assistant/documents/document-delivery.js';
import { WahaPdfStagingService } from '../../src/assistant/documents/waha-pdf-staging.service.js';
import { ReceivedMediaService } from '../../src/assistant/media/received-media.service.js';
import { FileRejected, FilesService } from '../../src/files/files.service.js';
import { WahaDeliveryService } from '../../src/whatsapp/waha-delivery.service.js';
import { WhatsAppMediaService } from '../../src/whatsapp/whatsapp-media.service.js';
import type { ModelRequest, ModelResponse, NeroModel } from '../../src/assistant/model/nero-model.js';
import { NiloService } from '../../src/assistant/nilo.service.js';
import type { ToolRegistry } from '../../src/assistant/tools/registry.js';
import { CrmModule } from '../../src/crm/crm.module.js';
import { CustomersModule } from '../../src/customers/customers.module.js';
import { DatabaseService } from '../../src/database/database.module.js';
import { currentContext } from '../../src/database/tenant-context.js';
import type { R2StorageService } from '../../src/files/r2-storage.service.js';
import { FinanceModule } from '../../src/finance/finance.module.js';
import { ReportsModule } from '../../src/reports/reports.module.js';
import { OutboxDispatcherService } from '../../src/jobs/outbox-dispatcher.service.js';
import { SalesModule } from '../../src/sales/sales.module.js';
import { SalesService } from '../../src/sales/sales.service.js';
import { ServicesModule } from '../../src/services/services.module.js';
import { UsersModule } from '../../src/users/users.module.js';
import { UsersService } from '../../src/users/users.service.js';
import { WhatsAppConnectionService } from '../../src/whatsapp/whatsapp-connection.service.js';
import { WhatsAppLinkService } from '../../src/whatsapp/whatsapp-link.service.js';
import { WhatsAppOutboundService } from '../../src/whatsapp/whatsapp-outbound.service.js';
import { createHttpApp, createTestDatabase, seedCompany, type TestDb } from './crm-test-env.js';
import { createToolRegistry } from '../../src/assistant/tools/index.js';
import { testReadServices } from './nero-test-kit.js';
import { seedExemptPlan } from './billing-seed.js';

type Db = TestDb;
export type CompanyKey = 'A' | 'B' | 'C';
/** `companyLinkId` fica vazio enquanto a empresa não estiver vinculada ao número (ver `opts.companies` e `bindCompany`). */
export type Seeded = { companyId: string; companyLinkId: string; tradeName: string; taxId: string | null };
export type OutboundRow = typeof s.whatsappOutboundMessages.$inferSelect;
export type NeroConversation = typeof s.neroConversations.$inferSelect;
export type InboxEventInput = typeof s.whatsappInboxEvents.$inferInsert;

export const SENDER = '5511999990001';
export const CHAT = `${SENDER}@c.us`;
const PDF_KEY = Buffer.alloc(32, 7).toString('base64');

/** Modelo roteirizado: devolve as respostas na ordem e guarda o que recebeu em cada chamada. */
export class ScriptedModel implements NeroModel {
  readonly name = 'roteiro';
  /** JSON de instruções e entrada de cada chamada (busca por texto). */
  readonly seen: string[] = [];
  /** A requisição inteira de cada chamada (esquema das ferramentas incluído). */
  readonly requests: ModelRequest[] = [];
  script: ModelResponse[] = [];
  enabled() { return true; }
  async respond(request: ModelRequest) {
    this.seen.push(JSON.stringify({ instructions: request.instructions, input: request.input }));
    this.requests.push(structuredClone(request));
    return this.script.shift() ?? { output: [], outputText: 'sem roteiro', usage: null };
  }
}
export const call = (name: string, args: unknown, id = randomUUID()): ModelResponse => ({ output: [{ type: 'function_call', name, call_id: id, arguments: JSON.stringify(args) }], outputText: '', usage: null });
export const say = (text: string): ModelResponse => ({ output: [], outputText: text, usage: null });
export const propose = (...ops: Array<[string, Record<string, unknown>]>) =>
  call('propor_operacoes', { operacoes: ops.map(([operacao, dados]) => ({ operacao, dados_json: JSON.stringify(dados) })) });

export type MultiCompanyKit = {
  db: Db; nilo: NiloService; model: ScriptedModel; conversations: ConversationService; actions: ActionService;
  wahaDelivery: WahaDeliveryService;
  /** Só com `storage`: os dublês de download e de armazenamento, para espionar e forçar falhas. `r2` só existe no modo 'real'. */
  storage: { download: WhatsAppMediaService; files: FilesService; r2: FakeR2 | null } | null;
  /** Despachante real. Só cria a conexão com o Redis quando é pedido; `close()` do kit a encerra. */
  dispatcher(): OutboxDispatcherService;
  sales: SalesService; users: UsersService; media: ReceivedMediaService; delivery: NeroDocumentDelivery; outboundService: WhatsAppOutboundService; links: WhatsAppLinkService; registry: ToolRegistry; orchestrator: AgentOrchestrator;
  link: { id: string; userId: string; connectionId: string; senderId: string };
  activationId: string; ownerId: string;
  companies: { A: Seeded; B: Seeded; C: Seeded }; extra: Seeded[];
  /** Grava a entrada WAHA e devolve o id. */
  inbox(text: string, extra?: Partial<InboxEventInput>): Promise<string>;
  /** Entrada WAHA processada pelo NiloService completo. */
  turn(text: string): Promise<void>;
  outbound(): Promise<OutboundRow[]>;
  conversation(): Promise<NeroConversation | null>;
  revokeCompany(key: CompanyKey): Promise<void>;
  /** Vincula ao número uma empresa que ainda não está vinculada (ex.: depois de revogar). */
  bindCompany(key: CompanyKey): Promise<string>;
  close(): Promise<void>;
};

type Options = {
  /** Empresas vinculadas ao número no início. Padrão: as três. */
  companies?: CompanyKey[];
  tradeNames?: Partial<Record<CompanyKey, string>>;
  taxIds?: Partial<Record<CompanyKey, string | null>>;
  /** Empresas a mais na conta de A, vinculadas e com `nero.use` (teste do limite de 5). */
  extraCompanies?: number;
  /** Armazenamento de arquivos recebidos simulado: o download devolve bytes fixos e o arquivo vira uma linha READY em stored_files. */
  /** `true`: FilesService simulado (linha READY, sem R2). `'real'`: FilesService de verdade como gestaonf_app, com R2 em memória (`storage.r2`). */
  storage?: boolean | 'real';
  /** Modelo no lugar do roteirizado (avaliação ao vivo). O `kit.model` roteirizado continua existindo, mas o orquestrador usa este. */
  model?: NeroModel;
};

/** Modo 'real': FilesService de verdade, como gestaonf_app, com R2 em memória. Registra o contexto de cada PUT. */
function fakeR2() {
  const contexts: unknown[] = [];
  return {
    enabled: true, contexts,
    config: { bucket: 'bucket-teste', companyQuotaBytes: 50 * 1024 * 1024 },
    put: vi.fn(async () => { contexts.push(currentContext()); }),
    remove: vi.fn(async () => undefined),
  };
}
export type FakeR2 = ReturnType<typeof fakeR2>;
async function validPdf() { const doc = await PDFDocument.create(); doc.addPage(); return Buffer.from(await doc.save()); }

/** Download simulado: devolve sempre os mesmos bytes (o `FakeFiles` não interpreta o conteúdo). */
class FakeDownload extends WhatsAppMediaService {
  constructor(private readonly bytes = Buffer.from('%PDF-1.4 teste')) { super(undefined as never, undefined as never, undefined as never, undefined as never); }
  override async download(): Promise<{ bytes: Buffer; mimeType: string | null }> { return { bytes: this.bytes, mimeType: 'application/pdf' }; }
}
/**
 * Armazenamento simulado: sem R2, grava só a linha READY em stored_files, na empresa do contexto. Como o real, o mesmo pedido
 * reaproveita a linha anterior só se ela está READY; uma linha descartada que ainda guarda a chave falha (FAILED).
 */
class FakeFiles extends FilesService {
  constructor(private readonly store: DatabaseService) { super(store, undefined as never); }
  override get storageEnabled() { return true; }
  override async storeReceivedFile(ctx: Parameters<FilesService['storeReceivedFile']>[0], input: Parameters<FilesService['storeReceivedFile']>[1]) {
    const key = randomUUID();
    const previous = async () => (await this.store.db.select().from(s.storedFiles).where(and(
      eq(s.storedFiles.companyId, ctx.companyId), eq(s.storedFiles.createdByUserId, ctx.userId), eq(s.storedFiles.requestKey, input.requestKey),
    )))[0];
    const reuse = (row: typeof s.storedFiles.$inferSelect) => {
      if (row.status !== 'READY') throw new FileRejected('FAILED');
      return { ...row, sizeBytes: input.bytes.length };
    };
    const earlier = await previous();
    if (earlier) return reuse(earlier);
    const [file] = await this.store.db.insert(s.storedFiles).values({
      companyId: ctx.companyId, createdByUserId: ctx.userId, requestKey: input.requestKey, requestHash: '0'.repeat(64), fileName: input.fileName, mimeType: input.mimeType,
      expectedBytes: input.bytes.length, sizeBytes: input.bytes.length, sha256: '1'.repeat(64), pageCount: 1, bucket: 'teste', stagingKey: `nero/${ctx.companyId}/${key}`, objectKey: `objects/${key}`,
      status: 'READY', expiresAt: new Date(Date.now() + 3_600_000), unattachedExpiresAt: new Date(Date.now() + 3_600_000), readyAt: new Date(),
    }).onConflictDoNothing().returning();
    return file ? { ...file, sizeBytes: input.bytes.length } : reuse((await previous())!);
  }
}

@Module({ imports: [SalesModule, FinanceModule, CrmModule, CustomersModule, ServicesModule, ReportsModule, UsersModule] })
class KitFeature {}

/**
 * Harness multiempresa: banco real, serviços reais e o NiloService completo (WAHA); só o modelo é roteirizado e o
 * transporte não existe (as saídas ficam na fila). A e B são da mesma conta e o usuário é titular delas. C é de outra
 * conta, onde o usuário é membro só com `nero.use`, `sales.access` e `customers.access` (sem escrita).
 */
export async function createMultiCompanyKit(opts: Options = {}): Promise<MultiCompanyKit> {
  // Só as variáveis do próprio kit são restauradas ao fechar (nada de unstubAllEnvs): dois kits convivem no mesmo arquivo.
  const env: Record<string, string> = {
    WHATSAPP_PROVIDER: 'WAHA', NERO_WAHA_BASE_URL: 'http://waha.test:3000', NERO_WAHA_SESSION: 'default', NERO_WAHA_ACCOUNT_ID: '5500000000000@c.us',
    NERO_WAHA_DISPLAY_PHONE_NUMBER: '5500000000000', NERO_WAHA_API_KEY: 'chave-sintetica', NERO_WAHA_WEBHOOK_SECRET: 'segredo-sintetico',
    NERO_WAHA_PDF_KEY: PDF_KEY, NERO_WAHA_PDF_KEY_ID: 'teste',
  };
  const previousEnv = Object.fromEntries(Object.keys(env).map((name) => [name, process.env[name]]));
  for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
  const restoreEnv = () => { for (const [name, value] of Object.entries(previousEnv)) vi.stubEnv(name, value); };

  const database = await createTestDatabase('nero_mc');
  const db = database.db;
  let app: Awaited<ReturnType<typeof createHttpApp>> | null = null;
  try {
    await database.migrate();
    app = await createHttpApp(db, KitFeature);
    const databaseService = app.get(DatabaseService);

    const names: Record<CompanyKey, string> = { A: 'Alfa Serviços', B: 'Beta Consultoria', C: 'Gama Obras', ...opts.tradeNames };
    const taxIds: Record<CompanyKey, string | null> = { A: '11111111000101', B: '22222222000202', C: '33333333000303', ...opts.taxIds };
    const linked = new Set<CompanyKey>(opts.companies ?? ['A', 'B', 'C']);

    // A e B: mesma conta, o usuário é o titular.
    const seedA = await seedCompany(db, names.A);
    const ownerId = seedA.ownerId;
    await db.update(s.companies).set({ taxId: taxIds.A }).where(eq(s.companies.id, seedA.companyId));
    const [b] = await db.insert(s.companies).values({ accountId: seedA.accountId, tradeName: names.B, taxId: taxIds.B }).returning();
    await db.insert(s.companyUsers).values({ companyId: b.id, userId: ownerId, role: 'OWNER' });
    await seedExemptPlan(db, { accountId: seedA.accountId, companyId: b.id, ownerId });
    const extraRows: { id: string; tradeName: string; taxId: string | null }[] = [];
    for (let index = 0; index < (opts.extraCompanies ?? 0); index++) {
      const tradeName = `Extra ${index + 1}`;
      const taxId = `4444444400${String(index + 1).padStart(2, '0')}00`.slice(0, 14);
      const [extra] = await db.insert(s.companies).values({ accountId: seedA.accountId, tradeName, taxId }).returning();
      await db.insert(s.companyUsers).values({ companyId: extra.id, userId: ownerId, role: 'OWNER' });
      await seedExemptPlan(db, { accountId: seedA.accountId, companyId: extra.id, ownerId });
      extraRows.push({ id: extra.id, tradeName, taxId });
    }
    // C: outra conta; o usuário é membro com permissões limitadas.
    const seedC = await seedCompany(db, names.C);
    await db.update(s.companies).set({ taxId: taxIds.C }).where(eq(s.companies.id, seedC.companyId));
    await db.insert(s.companyUsers).values({ companyId: seedC.companyId, userId: ownerId, role: 'COLLABORATOR' });
    await db.insert(s.accountMembers).values({ accountId: seedC.accountId, userId: ownerId, roleLabel: 'COLLABORATOR', permissions: ['nero.use', 'sales.access', 'customers.access'] });

    // O mesmo número WAHA vinculado às empresas.
    const activationId = randomUUID();
    const [connection] = await db.insert(s.whatsappConnections).values({
      provider: 'WAHA', wahaSession: 'default', wahaAccountId: '5500000000000@c.us', displayPhoneNumber: '5500000000000',
      status: 'ACTIVE', graphApiVersion: null, activationId, activatedAt: new Date(),
    }).returning();
    const [linkRow] = await db.insert(s.whatsappLinks).values({ connectionId: connection.id, userId: ownerId, senderId: SENDER, phoneE164: `+${SENDER}` }).returning();
    await db.insert(s.whatsappSessions).values({ linkId: linkRow.id, userId: ownerId });
    const bind = async (companyId: string) => {
      const [challenge] = await db.insert(s.whatsappLinkChallenges).values({
        connectionId: connection.id, userId: ownerId, companyId, tokenHash: randomUUID().replace(/-/g, '').padEnd(64, '0'), status: 'CONFIRMED',
        candidateSenderId: SENDER, expiresAt: new Date(Date.now() + 600_000), confirmedAt: new Date(),
      }).returning();
      const [row] = await db.insert(s.whatsappLinkCompanies).values({ linkId: linkRow.id, connectionId: connection.id, userId: ownerId, companyId, challengeId: challenge.id }).returning();
      return row.id;
    };

    const companies: MultiCompanyKit['companies'] = {
      A: { companyId: seedA.companyId, companyLinkId: '', tradeName: names.A, taxId: taxIds.A },
      B: { companyId: b.id, companyLinkId: '', tradeName: names.B, taxId: taxIds.B },
      C: { companyId: seedC.companyId, companyLinkId: '', tradeName: names.C, taxId: taxIds.C },
    };
    for (const key of ['A', 'B', 'C'] as const) if (linked.has(key)) companies[key].companyLinkId = await bind(companies[key].companyId);
    const extra: Seeded[] = [];
    for (const row of extraRows) extra.push({ companyId: row.id, companyLinkId: await bind(row.id), tradeName: row.tradeName, taxId: row.taxId });

    const model = new ScriptedModel();
    const r2 = opts.storage === 'real' ? fakeR2() : null;
    const storage = opts.storage ? {
      download: new FakeDownload(r2 ? await validPdf() : undefined),
      files: r2 ? new FilesService(databaseService, r2 as unknown as R2StorageService) : new FakeFiles(databaseService),
      r2,
    } : null;
    const services = testReadServices(app, storage ? { media: new ReceivedMediaService(databaseService, storage.download, storage.files) } : {});
    const registry = createToolRegistry(databaseService, services);
    const media = services.media;
    const actions = new ActionService(databaseService, registry);
    const connections = new WhatsAppConnectionService(databaseService);
    const links = new WhatsAppLinkService(databaseService, connections);
    const conversations = new ConversationService(databaseService);
    const orchestrator = new AgentOrchestrator(databaseService, opts.model ?? model, registry, actions);
    // O cliente da Meta só sobe PDF de vínculo Meta; neste harness (WAHA) ele nunca é usado.
    const delivery = new NeroDocumentDelivery(databaseService, {} as never, new WahaPdfStagingService(databaseService));
    const outboundService = new WhatsAppOutboundService(databaseService);
    // A conciliação só toca o banco: o cliente do WAHA não é usado neste harness.
    const wahaDelivery = new WahaDeliveryService(databaseService, undefined as never, links, connections, new WahaPdfStagingService(databaseService));
    const dispatchers: OutboxDispatcherService[] = [];
    const dispatcher = () => {
      if (!process.env.REDIS_URL) vi.stubEnv('REDIS_URL', 'redis://127.0.0.1:6379');
      const created = new OutboxDispatcherService(databaseService, wahaDelivery);
      dispatchers.push(created);
      return created;
    };
    const nilo = new NiloService(
      databaseService, links, outboundService, connections,
      conversations, actions, orchestrator, {} as never, media,
    );

    const inbox = async (text: string, overrides: Partial<InboxEventInput> = {}) => {
      const [event] = await db.insert(s.whatsappInboxEvents).values({
        connectionId: connection.id, providerMessageId: `waha:${randomUUID()}`, senderId: SENDER, senderResolution: 'RESOLVED', activationId, chatId: CHAT,
        providerOccurredAt: new Date(), eventType: 'MESSAGE', messageType: 'text', messageText: text, payload: { source: 'WAHA' }, ...overrides,
      }).returning();
      return event.id;
    };
    const keyOf = (key: CompanyKey) => companies[key];

    return {
      db, nilo, model, conversations, actions, wahaDelivery, storage, dispatcher, sales: app.get(SalesService), users: app.get(UsersService), media, delivery, outboundService, links, registry, orchestrator,
      link: { id: linkRow.id, userId: ownerId, connectionId: connection.id, senderId: SENDER },
      activationId, ownerId, companies, extra,
      inbox,
      async turn(text) { await nilo.processInboxEvent(await inbox(text), activationId); },
      outbound: () => db.select().from(s.whatsappOutboundMessages).where(eq(s.whatsappOutboundMessages.linkId, linkRow.id))
        .orderBy(asc(s.whatsappOutboundMessages.createdAt), asc(s.whatsappOutboundMessages.id)),
      async conversation() {
        const [open] = await db.select().from(s.neroConversations).where(and(eq(s.neroConversations.linkId, linkRow.id), ne(s.neroConversations.status, 'CLOSED'))).limit(1);
        return open ?? null;
      },
      async revokeCompany(key) {
        await db.update(s.whatsappLinkCompanies).set({ status: 'REVOKED', revokedAt: new Date() }).where(eq(s.whatsappLinkCompanies.id, keyOf(key).companyLinkId));
      },
      async bindCompany(key) {
        const seeded = keyOf(key);
        seeded.companyLinkId = await bind(seeded.companyId);
        return seeded.companyLinkId;
      },
      async close() {
        try { await Promise.all(dispatchers.map((created) => created.close())); await app?.close(); } finally { await database.drop(); restoreEnv(); }
      },
    };
  } catch (error) {
    try { await app?.close(); } finally { await database.drop(); restoreEnv(); }
    throw error;
  }
}
