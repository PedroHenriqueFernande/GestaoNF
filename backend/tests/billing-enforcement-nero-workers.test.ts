// backend/tests/billing-enforcement-nero-workers.test.ts
// Spec Planos 11.5 e 17 "Enforcement" (Etapa 6). PERMANENTE: o Nero e os workers em empresa só leitura (RN-25, RN-26, Q3).
// Cenário da 3.11: a empresa A é operacional e a B fica só leitura (plano ativo com o acesso vencido), do mesmo titular.
import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { Module } from '@nestjs/common';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { and, eq, inArray, isNotNull, like } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as s from '@gestaonf/database/schema';
import { TurnScope } from '../src/assistant/company-scope.js';
import type { ExecutionContext } from '../src/assistant/execution-context.js';
import { AuthModule } from '../src/auth/auth.module.js';
import { NeroDocumentDelivery } from '../src/assistant/documents/document-delivery.js';
import { WahaPdfStagingService } from '../src/assistant/documents/waha-pdf-staging.service.js';
import { CrmModule } from '../src/crm/crm.module.js';
import { createLeadSchema } from '../src/crm/crm.schemas.js';
import { createFormSchema, updateFormSchema } from '../src/crm/form.schemas.js';
import { FormsService } from '../src/crm/forms.service.js';
import { LeadCaptureService } from '../src/crm/lead-capture.service.js';
import { createMeetingSchema } from '../src/crm/meeting.schemas.js';
import { MeetingReminderService } from '../src/crm/meeting-reminder.service.js';
import { MeetingsService } from '../src/crm/meetings.service.js';
import { PublicRequestExceptionFilter } from '../src/common/public-request-exception.filter.js';
import { registerPublicRequestHandling, registerPublicRouteLimits } from '../src/common/public-routes.js';
import { CustomersModule } from '../src/customers/customers.module.js';
import type { DatabaseService } from '../src/database/database.module.js';
import type { SystemDatabaseService } from '../src/database/system-database.service.js';
import { AccountantXmlCandidates } from '../src/fiscal/accountant-xml-candidates.js';
import { AccountantXmlDeliveryService } from '../src/fiscal/accountant-xml-delivery.service.js';
import { NfseXmlExportService } from '../src/fiscal/nfse-xml-export.service.js';
import { NfseWorkerService } from '../src/jobs/nfse-worker.service.js';
import { LOCKED_COLLABORATOR_MESSAGE, LOCKED_OWNER_MESSAGE, NOT_ALLOWED_GUIDANCE } from '../src/permissions/actor.js';
import { resolveActor } from '../src/permissions/permission-resolver.js';
import { NeroNfseFollowupService } from '../src/assistant/fiscal/nfse-followup.service.js';
import { WahaDeliveryService } from '../src/whatsapp/waha-delivery.service.js';
import type { WahaClient } from '../src/whatsapp/waha.client.js';
import { WhatsAppConnectionService } from '../src/whatsapp/whatsapp-connection.service.js';
import { WhatsAppSendService } from '../src/whatsapp/whatsapp-send.service.js';
import type { OutboundDocument, OutboundMimeType } from '../src/whatsapp/whatsapp-outbound.service.js';
import { ReportsModule } from '../src/reports/reports.module.js';
import { ServicesModule } from '../src/services/services.module.js';
import { SupportActionsService } from '../src/support/support-actions.service.js';
import { SUPPORT_LLM, type SupportLlmClient, type SupportLlmRequest } from '../src/support/llm/support-llm.client.js';
import { SupportModule } from '../src/support/support.module.js';
import { SupportToolRegistry } from '../src/support/tools/tool-registry.js';
import { emailStack, productionWorld, seedDocument } from './accountant-xml-fixtures.js';
import { AUTH_TEST_SECRET, issueTokensAtCurrentVersion } from './helpers/auth-test-kit.js';
import { seedExemptPlan, setActivePlan } from './helpers/billing-seed.js';
import { adminContextDatabaseOf, createHttpApp, createTestDatabase, seedCompany, type TestDb } from './helpers/crm-test-env.js';
import { nfseNero } from './helpers/nero-nfse-kit.js';
import { proposed } from './helpers/nero-xml-kit.js';
import { call, createMultiCompanyKit, say, type MultiCompanyKit, type Seeded } from './helpers/nero-multicompany-kit.js';
import {
  createConfirmedSale, createIsolatedDatabase, createWorld, emitAndAuthorize, fiscalServices, lookupStub, preserveFiscalEnv, previewAndEmit,
  inJob, nfseWorkerOf, saleCancellationService, sefinStub, type SefinRequest,
} from './nfse-fixtures.js';
import { asCompany } from './rls/context-kit.js';

const PAST = new Date('2026-01-07T03:00:00Z');
/** Leva a empresa a só leitura: plano ACTIVE com o acesso vencido (cenário da 3.11). */
const block = (db: TestDb, companyId: string) => setActivePlan(db, companyId, { due: '2026-01-01', accessUntil: PAST });
const READ_ONLY_TEXT = 'não foi reconhecido. Ela está em modo somente leitura.';
const DELIVERING = ['enviar_relatorio_pdf', 'enviar_nota', 'enviar_proposta_pdf', 'enviar_xmls_whatsapp'];

// ---------------------------------------------------------------------------------------------------------------------
// Nero (RN-25): casos 1 a 3, mais o aviso do turno e a recusa por empresa dentro de um turno com várias.
// ---------------------------------------------------------------------------------------------------------------------
describe('Nero em empresa só leitura (RN-25)', () => {
  let kit: MultiCompanyKit;
  let A: Seeded, B: Seeded, X: Seeded;

  beforeAll(async () => {
    kit = await createMultiCompanyKit({ extraCompanies: 1 });
    ({ A, B } = kit.companies);
    [X] = kit.extra;
    await block(kit.db, B.companyId);
  }, 120_000);
  afterAll(async () => { await kit?.close(); });

  /** Escopo de turno real do kit; devolve o contexto de execução de cada empresa pedida. */
  async function contexts(...companies: Seeded[]) {
    const eligible = await kit.links.eligibleCompanies(kit.link.id, kit.ownerId);
    const conversation = await kit.conversations.resumeOrOpen({ id: kit.link.id, userId: kit.link.userId }, eligible);
    const [event] = await kit.db.insert(s.whatsappInboxEvents).values({
      connectionId: kit.link.connectionId, providerMessageId: `waha:${randomUUID()}`, senderId: kit.link.senderId, eventType: 'MESSAGE', messageType: 'text', messageText: 'x', payload: {},
    }).returning();
    const [run] = await kit.db.insert(s.assistantRuns).values({ inboxEventId: event.id, linkId: kit.link.id, companyId: null, userId: kit.ownerId, model: 'teste' }).returning();
    const scope = TurnScope.create(adminContextDatabaseOf(kit.db).db, eligible, { channel: 'WHATSAPP', confirmation: 'TEXT', userId: kit.ownerId, linkId: kit.link.id, conversationId: conversation.id, runId: run.id }, null);
    const result = new Map<string, ExecutionContext>();
    for (const company of companies) result.set(company.companyId, (await scope.context(scope.byCompanyId(company.companyId)!))!);
    return result;
  }

  it('caso 1: o registro não entrega escrita nem arquivo à empresa só leitura e mantém tudo na operacional', async () => {
    const ctx = await contexts(A, B);
    const ctxA = ctx.get(A.companyId)!, ctxB = ctx.get(B.companyId)!;
    expect(ctxB.actor.access).toBe('READ_ONLY');
    expect(kit.registry.writeOperations(ctxB)).toEqual([]);
    const readsB = kit.registry.readTools(ctxB);
    expect(readsB.length).toBeGreaterThan(0);
    expect(readsB.filter((tool) => tool.delivers === 'file')).toEqual([]);
    expect(kit.registry.writeOperations(ctxA).length).toBeGreaterThan(0);
    const readsA = kit.registry.readTools(ctxA);
    expect(readsA.filter((tool) => tool.delivers === 'file').map((tool) => tool.name).sort()).toEqual([...DELIVERING].sort());
  });

  it('toda ferramenta que entrega documento declara delivers: file (revisão da Etapa 6)', () => {
    const delivering = kit.registry.all().filter((tool) => tool.kind === 'READ' && tool.sendsDocument);
    expect(delivering.map((tool) => tool.name).sort()).toEqual([...DELIVERING].sort());
    expect(delivering.every((tool) => tool.kind === 'READ' && tool.delivers === 'file')).toBe(true);
  });

  it('caso 2: a empresa bloqueada entre a pergunta e a resposta recusa a confirmação, sem gravar', async () => {
    const ctx = (await contexts(X)).get(X.companyId)!;
    expect(ctx.actor.access).toBe('OPERATIONAL');
    const proposal = await kit.actions.propose(ctx, [{ tool: 'criar_cliente', args: { name: 'Cliente Pendente' } }]);
    if (!proposal.ok) throw new Error('proposta recusada');
    // A empresa vai a só leitura depois da pergunta; o contexto da conversa ainda diz "operacional".
    await block(kit.db, X.companyId);
    const result = await kit.actions.confirm(proposal.actionId, ctx);
    expect(result).toEqual({ status: 'COMPANY_READ_ONLY', message: `O pagamento da empresa ${X.tradeName} ${READ_ONLY_TEXT}` });
    expect(await kit.db.select().from(s.customers).where(eq(s.customers.companyId, X.companyId))).toHaveLength(0);
    const [action] = await kit.db.select().from(s.assistantActions).where(eq(s.assistantActions.id, proposal.actionId));
    expect(action.status).toBe('FAILED');
    // Reconfirmar não grava nada.
    expect(await kit.actions.confirm(proposal.actionId, ctx)).toMatchObject({ status: 'NOT_PENDING' });
  });

  it('a proposta para a empresa só leitura é recusada com o aviso da RN-25', async () => {
    const ctxB = (await contexts(B)).get(B.companyId)!;
    const result = await kit.actions.propose(ctxB, [{ tool: 'criar_cliente', args: { name: 'Não grava' } }]);
    expect(result).toMatchObject({ ok: false, cause: { kind: 'FORBIDDEN', message: `O pagamento da empresa ${B.tradeName} ${READ_ONLY_TEXT}` } });
    expect(await kit.db.select().from(s.assistantActions).where(and(eq(s.assistantActions.companyId, B.companyId), eq(s.assistantActions.status, 'AWAITING_CONFIRMATION')))).toHaveLength(0);
  });

  it('o turno avisa a empresa só leitura e, com várias empresas, recusa proposta e arquivo só dela', async () => {
    kit.model.script = [say('ok')];
    await kit.turn('oi');
    expect(kit.model.seen.at(-1)).toContain(`O pagamento da empresa ${B.tradeName} ${READ_ONLY_TEXT}`);
    expect(kit.model.seen.at(-1)).not.toContain(`O pagamento da empresa ${A.tradeName} ${READ_ONLY_TEXT}`);

    const proposeB = call('propor_operacoes', { empresa: B.tradeName, operacoes: [{ operacao: 'criar_cliente', dados_json: JSON.stringify({ name: 'Cliente da Beta' }) }] });
    const fileB = call('enviar_xmls_whatsapp', { empresa: B.tradeName, mes: 'dezembro' });
    kit.model.script = [proposeB, fileB, say('ok')];
    await kit.turn('cadastra um cliente e manda os xmls da beta');
    const lastRequest = JSON.stringify(kit.model.requests.at(-1)!.input);
    expect(lastRequest).toContain(`O pagamento da empresa ${B.tradeName} ${READ_ONLY_TEXT}`);
    const rows = await kit.db.select().from(s.assistantActions).where(and(eq(s.assistantActions.companyId, B.companyId), inArray(s.assistantActions.toolName, ['propor_operacoes', 'enviar_xmls_whatsapp'])));
    expect(rows).toEqual([]);
    expect((await kit.outbound()).filter((row) => row.messageType === 'document')).toEqual([]);
  });
  it('caso 10: arquivo que já estava na fila é cancelado com COMPANY_READ_ONLY, sem chamar o WAHA; o texto da mesma empresa sai', async () => {
    const ctxB = (await contexts(B)).get(B.companyId)!;
    const base = { connectionId: kit.link.connectionId, recipientId: kit.link.senderId, chatId: `${kit.link.senderId}@c.us`, originAt: null, linkId: kit.link.id,
      companyId: B.companyId, companyLinkId: B.companyLinkId, conversationId: ctxB.conversationId };
    // Os dois entram na fila antes do bloqueio de B no mundo real; aqui B já está só leitura, que é o estado em que o despacho os encontra.
    const uploaded = await kit.delivery.upload(ctxB, { bytes: Buffer.from('%PDF-1.4 fila'), fileName: 'fila.pdf', mimeType: 'application/pdf' });
    if (!('kind' in uploaded)) throw new Error('Esperado arquivo preparado do WAHA');
    const document: OutboundDocument = { kind: 'WAHA_STAGED', stagingId: uploaded.stagingId, fileName: 'fila.pdf', mimeType: 'application/pdf' };
    const documentId = (await kit.outboundService.enqueueDocument({ ...base, body: 'legenda', logicalKey: `k-${randomUUID()}`, document }))!;
    const textId = (await kit.outboundService.enqueueText({ ...base, body: 'texto da B', logicalKey: `k-${randomUUID()}` }))!;
    const sendFile = vi.fn(async () => { throw new Error('o WAHA não pode receber o arquivo'); });
    const sendText = vi.fn(async () => ({ kind: 'ACCEPTED' as const, providerMessageId: `waha-${randomUUID()}` }));
    const database = { db: kit.db } as never;
    const connections = new WhatsAppConnectionService(database);
    const config = connections.config();
    if (config.provider !== 'WAHA') throw new Error('Ambiente de teste sem WAHA configurado');
    const waha = { getSession: async () => ({ status: 'WORKING', accountId: config.accountId }), sendFile, sendText } as unknown as WahaClient;
    const sender = new WhatsAppSendService(database, {} as never, kit.links, connections, new WahaDeliveryService(database, waha, kit.links, connections, new WahaPdfStagingService(database)));
    const jobOf = async (id: string) => {
      const [outbox] = await kit.db.select().from(s.integrationOutbox).where(eq(s.integrationOutbox.aggregateId, id));
      return { outboundMessageId: id, outboxId: outbox.id, attemptsMade: 0, maxAttempts: 3 };
    };
    await sender.process(await jobOf(documentId));
    await sender.process(await jobOf(textId));
    const rowOf = async (id: string) => (await kit.db.select().from(s.whatsappOutboundMessages).where(eq(s.whatsappOutboundMessages.id, id)))[0];
    expect(await rowOf(documentId)).toMatchObject({ status: 'CANCELED', failureReason: 'COMPANY_READ_ONLY' });
    expect(sendFile).not.toHaveBeenCalled();
    expect(await rowOf(textId)).toMatchObject({ status: 'SENT' });
    expect(sendText).toHaveBeenCalledTimes(1);
    const [staged] = await kit.db.select().from(s.whatsappWahaPdfStaging).where(eq(s.whatsappWahaPdfStaging.id, uploaded.stagingId));
    expect(staged).toMatchObject({ payload: null, clearedReason: 'CANCELED' });
  });
});

describe('Nero: só leitura única e usuário travado (RN-25)', () => {
  let kit: MultiCompanyKit;
  let A: Seeded, B: Seeded, C: Seeded;

  beforeAll(async () => {
    // Só a B está vinculada ao número; a A (do mesmo titular) segue operacional.
    kit = await createMultiCompanyKit({ companies: ['B'] });
    ({ A, B, C } = kit.companies);
    await block(kit.db, B.companyId);
  }, 120_000);
  afterAll(async () => { await kit?.close(); });

  it('empresa só leitura sozinha no número: sem proposta nem arquivo no catálogo e com o aviso no turno', async () => {
    kit.model.script = [say('ok')];
    await kit.turn('oi');
    const [request] = kit.model.requests;
    const names = request.tools.map((tool) => (tool as { name?: string }).name);
    expect(names).not.toContain('propor_operacoes');
    for (const name of DELIVERING) expect(names).not.toContain(name);
    expect(names).toContain('consultar_vendas');
    expect(kit.model.seen[0]).toContain(`O pagamento da empresa ${B.tradeName} ${READ_ONLY_TEXT}`);
  });

  it('caso 3: usuário travado recebe a resposta fixa (titular) e o modelo não é chamado', async () => {
    await block(kit.db, A.companyId);
    await block(kit.db, C.companyId);
    const calls = kit.model.requests.length;
    const before = (await kit.outbound()).length;
    await kit.turn('quanto vendi hoje?');
    expect(kit.model.requests.length).toBe(calls);
    const outbound = await kit.outbound();
    expect(outbound).toHaveLength(before + 1);
    expect(outbound.at(-1)!.body).toBe(LOCKED_OWNER_MESSAGE);
  });

  it('caso 3: colaborador travado recebe a orientação de falar com o responsável', async () => {
    // O usuário deixa de ser titular das duas empresas do titular e fica só como colaborador na C, também bloqueada.
    await kit.db.update(s.companyUsers).set({ status: 'INACTIVE' }).where(and(eq(s.companyUsers.userId, kit.ownerId), inArray(s.companyUsers.companyId, [A.companyId, B.companyId])));
    await kit.bindCompany('C');
    const calls = kit.model.requests.length;
    await kit.turn('e agora?');
    expect(kit.model.requests.length).toBe(calls);
    expect((await kit.outbound()).at(-1)!.body).toBe(LOCKED_COLLABORATOR_MESSAGE);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// Workers (RN-26) e e-mails na fila (Q3)
// ---------------------------------------------------------------------------------------------------------------------
const NOV = new Date('2026-11-10T12:00:00Z');
const DAY1_0600 = new Date('2026-12-01T09:00:00Z'); // 01/12 06:00 em São Paulo
const automatic = (db: TestDb, companyId: string) => db.select().from(s.accountantXmlDeliveries).where(and(eq(s.accountantXmlDeliveries.companyId, companyId), eq(s.accountantXmlDeliveries.trigger, 'AUTOMATIC')));

describe('E-mails na fila e envio de XML ao contador (RN-26, Q3)', () => {
  let env: Awaited<ReturnType<typeof createIsolatedDatabase>>;
  beforeAll(async () => { env = await createIsolatedDatabase('billing_emails'); }, 90_000);
  afterAll(async () => { await env?.drop(); });
  afterEach(() => { vi.restoreAllMocks(); });

  function automation() {
    const stack = emailStack(env.db);
    const service = new AccountantXmlDeliveryService({ db: env.db } as unknown as DatabaseService, new NfseXmlExportService({ db: env.db } as unknown as DatabaseService), stack.emails, stack.provider, new AccountantXmlCandidates({ db: env.db } as unknown as SystemDatabaseService));
    return { stack, service };
  }
  async function seeded() {
    const { world, sale } = await productionWorld(env.db);
    await seedDocument(env.db, world, sale, { number: 1, authorizedAt: NOV });
    return world;
  }
  /** Libera o intervalo mínimo de 1 s do despachante entre duas tentativas. */
  const releaseGate = () => env.db.update(s.emailMessages).set({ lastAttemptAt: new Date(0) }).where(isNotNull(s.emailMessages.lastAttemptAt));
  const emailOf = async (companyId: string) => (await env.db.select().from(s.emailMessages).where(eq(s.emailMessages.companyId, companyId)))[0];

  it('caso 4: o ciclo do worker de XML ao contador não cria entrega para a empresa só leitura e cria para a operacional', async () => {
    const a = await seeded();
    const b = await seeded();
    await block(env.db, b.company);
    const { service } = automation();
    await service.runMonthlyAutomation(DAY1_0600);
    expect(await automatic(env.db, b.company)).toHaveLength(0);
    expect(await automatic(env.db, a.company)).toMatchObject([{ status: 'QUEUED', documentCount: 1 }]);
  });

  it('caso 7 (Q3): e-mails da empresa na fila viram CANCELED (UNKNOWN se podem ter saído) com COMPANY_READ_ONLY; os da operacional saem', async () => {
    const { stack, service } = automation();
    // Duas empresas que vão ser bloqueadas, enfileiradas antes da operacional (o despachante pega o mais antigo).
    const [queuedBefore, maybeSent, operational] = [await seeded(), await seeded(), await seeded()];
    await service.runMonthlyAutomation(DAY1_0600);
    const rows = await Promise.all([queuedBefore, maybeSent, operational].map((world) => emailOf(world.company)));
    expect(rows.map((row) => row.sendStatus)).toEqual(['QUEUED', 'QUEUED', 'QUEUED']);
    await env.db.update(s.emailMessages).set({ mayHaveSent: true }).where(eq(s.emailMessages.id, rows[1].id));
    await block(env.db, queuedBefore.company);
    await block(env.db, maybeSent.company);
    // O despachante pega o de menor available_at: a ordem é a do teste, à frente de qualquer outra mensagem do banco.
    for (const [index, id] of rows.map((row) => row.id).entries()) {
      await env.db.update(s.emailMessages).set({ availableAt: new Date(60_000 * (index + 1)) }).where(eq(s.emailMessages.id, id));
    }
    for (let round = 0; round < 3; round++) { await releaseGate(); await stack.dispatcher.dispatchOne(); }
    expect(await emailOf(queuedBefore.company)).toMatchObject({ sendStatus: 'CANCELED', lastErrorCode: 'COMPANY_READ_ONLY', encryptedPayload: null });
    expect(await emailOf(maybeSent.company)).toMatchObject({ sendStatus: 'UNKNOWN', lastErrorCode: 'COMPANY_READ_ONLY' });
    expect(await emailOf(operational.company)).toMatchObject({ sendStatus: 'ACCEPTED' });
    expect(stack.send).toHaveBeenCalledTimes(1);
  });
});

/** Entrega real (arquivo preparado e cifrado no banco, ligado à saída no enfileiramento) que também registra o que foi pedido. */
class StagedDelivery extends NeroDocumentDelivery {
  readonly files: { bytes: Buffer; fileName: string; mimeType: OutboundMimeType }[] = [];
  constructor(db: TestDb) { super({ db } as never, undefined as never, new WahaPdfStagingService({ db } as never)); }
  override async upload(ctx: ExecutionContext, file: { bytes: Buffer; fileName: string; mimeType: OutboundMimeType }) {
    this.files.push(file);
    return super.upload(ctx, file);
  }
}

// Banco, app Nest e dados dos casos 5, 6 e 8 e do assistente do site.
@Module({ imports: [CrmModule, AuthModule, CustomersModule, ServicesModule, ReportsModule, SupportModule] })
class WorkersFeature {}

describe('Workers e rotas públicas em empresa só leitura (RN-26)', () => {
  let env: Awaited<ReturnType<typeof createIsolatedDatabase>>;
  let app: NestFastifyApplication;
  let restoreFiscalEnv: () => void;

  beforeAll(async () => {
    vi.stubEnv('JWT_SECRET', AUTH_TEST_SECRET);
    vi.stubEnv('NERO_WAHA_PDF_KEY', Buffer.alloc(32, 7).toString('base64'));
    vi.stubEnv('NERO_WAHA_PDF_KEY_ID', 'teste');
    vi.stubEnv('SUPPORT_AI_ENABLED', 'true');
    vi.stubEnv('SUPPORT_OPENAI_API_KEY', 'chave-sintetica-de-teste');
    env = await createIsolatedDatabase('billing_workers');
    app = await createHttpApp(env.db, WorkersFeature, (instance) => {
      const adapter = instance.getHttpAdapter();
      registerPublicRouteLimits(adapter.getInstance());
      registerPublicRequestHandling(adapter.getInstance());
      instance.useGlobalFilters(new PublicRequestExceptionFilter(adapter));
    });
  }, 120_000);
  afterAll(async () => { await app?.close(); await env?.drop(); vi.unstubAllEnvs(); });
  beforeEach(() => { restoreFiscalEnv = preserveFiscalEnv(); });
  afterEach(() => { restoreFiscalEnv(); vi.restoreAllMocks(); });

  it('caso 5: o lembrete vencido da empresa só leitura não é entregue; o da operacional é', async () => {
    const meetings = app.get(MeetingsService), leads = app.get(LeadCaptureService), reminders = app.get(MeetingReminderService);
    const meetingOf = async (seed: Awaited<ReturnType<typeof seedCompany>>) => {
      const ctx = { userId: seed.ownerId, companyId: seed.companyId };
      const lead = await asCompany(ctx.companyId, ctx.userId, () => leads.create(ctx, createLeadSchema.parse({ lead: { name: 'Maria Souza' } }), randomUUID()));
      return asCompany(ctx.companyId, ctx.userId, () => meetings.create(ctx, createMeetingSchema.parse({ contactId: lead.leadId, opportunityId: lead.opportunityId, startsAt: '2030-01-15T10:00:00-03:00', endsAt: '2030-01-15T11:00:00-03:00', reminderMinutes: [30], allowConflict: false }), randomUUID()));
    };
    const operational = await seedCompany(env.db, 'Lembrete A');
    const readOnly = await seedCompany(env.db, 'Lembrete B');
    await meetingOf(operational);
    await meetingOf(readOnly);
    await block(env.db, readOnly.companyId);
    const stats = await reminders.dispatchDue(new Date('2030-01-15T12:31:00Z'));
    expect(stats).toMatchObject({ delivered: 1, canceled: 1 });
    const notificationsOf = (companyId: string) => env.db.select().from(s.userNotifications).where(eq(s.userNotifications.companyId, companyId));
    expect(await notificationsOf(operational.companyId)).toHaveLength(1);
    expect(await notificationsOf(readOnly.companyId)).toHaveLength(0);
    const occurrences = await env.db.select().from(s.crmMeetingReminderOccurrences).where(eq(s.crmMeetingReminderOccurrences.companyId, readOnly.companyId));
    expect(occurrences).toMatchObject([{ status: 'CANCELED', deliveredAt: null }]);
  });

  it('caso 6: o formulário ativo da empresa só leitura deixa de receber respostas; o da operacional continua', async () => {
    const forms = app.get(FormsService);
    const fields = [{ id: 'name', system: true, label: 'Nome' }, { id: 'phone', system: true, label: 'Telefone' }, { id: 'email', system: true, label: 'E-mail' }];
    const formOf = async (seed: Awaited<ReturnType<typeof seedCompany>>) => {
      const form = await asCompany(seed.companyId, seed.ownerId, () => forms.create({ userId: seed.ownerId, companyId: seed.companyId }, createFormSchema.parse({ name: 'Contato', fields }), randomUUID()));
      const view = (await app.inject({ method: 'GET', url: `/public/forms/${form.slug}` })).json<{ consentVersion: string; version: number }>();
      return { form, view };
    };
    const post = (slug: string, version: number, consentVersion: string, ip: string) => app.inject({
      method: 'POST', url: `/public/forms/${slug}/submissions`,
      headers: { 'content-type': 'application/json', 'idempotency-key': randomUUID(), 'x-forwarded-for': ip },
      payload: JSON.stringify({ formVersion: version, consent: true, consentVersion, answers: { name: 'Lia', phone: '11988881111', email: 'lia@x.com' } }),
    });
    const operational = await seedCompany(env.db, 'Formulário A');
    const readOnly = await seedCompany(env.db, 'Formulário B');
    const a = await formOf(operational);
    const b = await formOf(readOnly);
    await block(env.db, readOnly.companyId);
    const refused = await post(b.form.slug, b.view.version, b.view.consentVersion, '203.0.113.61');
    expect(refused.statusCode).toBe(409);
    expect(refused.json()).toMatchObject({ code: 'FORM_UNAVAILABLE', message: 'Formulário indisponível no momento.' });
    expect((await app.inject({ method: 'GET', url: `/public/forms/${b.form.slug}` })).json()).toMatchObject({ status: 'UNAVAILABLE' });
    expect(await env.db.select().from(s.crmLeadEntries).where(eq(s.crmLeadEntries.formId, b.form.id))).toHaveLength(0);
    const accepted = await post(a.form.slug, a.view.version, a.view.consentVersion, '203.0.113.62');
    expect(accepted.statusCode).toBe(201);
    expect(await env.db.select().from(s.crmLeadEntries).where(eq(s.crmLeadEntries.formId, a.form.id))).toHaveLength(1);
  });

  it('caso 11: formulário desativado de empresa operacional continua com o texto antigo', async () => {
    const forms = app.get(FormsService);
    const seed = await seedCompany(env.db, 'Formulário D');
    const fields = [{ id: 'name', system: true, label: 'Nome' }, { id: 'phone', system: true, label: 'Telefone' }, { id: 'email', system: true, label: 'E-mail' }];
    const created = await asCompany(seed.companyId, seed.ownerId, () => forms.create({ userId: seed.ownerId, companyId: seed.companyId }, createFormSchema.parse({ name: 'Contato', fields }), randomUUID()));
    const view = (await app.inject({ method: 'GET', url: `/public/forms/${created.slug}` })).json<{ consentVersion: string; version: number }>();
    const off = await asCompany(seed.companyId, seed.ownerId, () => forms.update({ userId: seed.ownerId, companyId: seed.companyId }, created.id, updateFormSchema.parse({ expectedVersion: created.version, status: 'INACTIVE' })));
    expect((await app.inject({ method: 'GET', url: `/public/forms/${created.slug}` })).json()).toMatchObject({ status: 'INACTIVE' });
    const refused = await app.inject({
      method: 'POST', url: `/public/forms/${created.slug}/submissions`,
      headers: { 'content-type': 'application/json', 'idempotency-key': randomUUID(), 'x-forwarded-for': '203.0.113.63' },
      payload: JSON.stringify({ formVersion: off.version, consent: true, consentVersion: view.consentVersion, answers: { name: 'Lia', phone: '11988881111', email: 'lia@x.com' } }),
    });
    expect(refused.statusCode).toBe(409);
    expect(refused.json()).toMatchObject({ code: 'FORM_INACTIVE', message: 'Este formulário não está mais recebendo respostas.' });
  });

  describe('caso 9: acompanhamento da NFS-e em só leitura (RN-25)', () => {
    /** Solicitação pedida com a empresa operacional; depois, opcionalmente, o bloqueio. O titular mantém uma segunda empresa operacional (C). */
    async function followup(options: { block: boolean }) {
      const world = await createWorld(env.db);
      await env.db.insert(s.companyUsers).values({ companyId: world.otherCompany, userId: world.owner, role: 'OWNER' });
      const delivery = new StagedDelivery(env.db);
      const nero = await nfseNero(env.db, world, { delivery });
      const ctx = await nero.context();
      const sweeper = new NeroNfseFollowupService(nero.fiscal.workerDatabase, nero.outbound, nero.conversations, delivery);
      const sale = await createConfirmedSale(env.db, world);
      const proposal = proposed(await nero.actions.propose(ctx, [{ tool: 'emitir_nfse', args: { numero_pedido: sale.orderCode } }]));
      expect(await nero.actions.confirm(proposal.actionId, ctx)).toMatchObject({ status: 'EXECUTED', followups: true });
      const [row] = await env.db.select().from(s.neroNfseFollowups).where(eq(s.neroNfseFollowups.assistantActionId, proposal.actionId));
      if (options.block) await block(env.db, world.company);
      await nero.authorize(row.emissionRequestId!);
      await sweeper.sweep(new Date(Date.now() + 61_000));
      const messages = await env.db.select().from(s.whatsappOutboundMessages).where(like(s.whatsappOutboundMessages.logicalKey, `nero-nfse:${row.id}:%`));
      const [after] = await env.db.select().from(s.neroNfseFollowups).where(eq(s.neroNfseFollowups.id, row.id));
      return { delivery, messages, after };
    }

    it('B só leitura: followup DONE, sem arquivo, com o aviso da RN-25 e sem o convite para pedir PDF/XML', async () => {
      const { delivery, messages, after } = await followup({ block: true });
      expect(after).toMatchObject({ status: 'DONE', outcome: 'AUTHORIZED' });
      expect(delivery.files).toEqual([]);
      expect(messages.filter((message) => message.messageType === 'DOCUMENT')).toEqual([]);
      expect(messages).toHaveLength(1);
      expect(messages[0].body.endsWith(`\n\nO pagamento da empresa Empresa Teste ${READ_ONLY_TEXT}`)).toBe(true);
      expect(messages[0].body).not.toContain('Se quiser o PDF ou o XML');
    });

    it('controle: a empresa operacional anexa o PDF', async () => {
      const { delivery, messages, after } = await followup({ block: false });
      expect(after).toMatchObject({ status: 'DONE', outcome: 'AUTHORIZED' });
      expect(delivery.files).toHaveLength(1);
      expect(messages).toMatchObject([{ messageType: 'DOCUMENT' }]);
      expect(messages[0].body).not.toContain('somente leitura');
    });
  });

  describe('caso 8: NFS-e já pedida por solicitante travado termina normalmente (RN-26)', () => {
    /** Roda o worker até a condição valer (as tarefas de outras notas do mesmo banco são consumidas no caminho). */
    async function drain(worker: NfseWorkerService, done: () => Promise<boolean>) {
      for (let round = 0; round < 25 && !(await done()); round++) await worker.dispatchOne();
      expect(await done()).toBe(true);
    }
    const workerOf = (services: ReturnType<typeof fiscalServices>) => nfseWorkerOf(env.db, services, saleCancellationService(env.db));
    const dpsOf = async (id: string) => (await env.db.select().from(s.nfseDps).where(eq(s.nfseDps.id, id)))[0];

    it('DPS em RESERVED ou READY é enviada pelo worker e autorizada, sem mensagem de permissão e sem descarte', async () => {
      const world = await createWorld(env.db);
      const sale = await createConfirmedSale(env.db, world);
      const calls: SefinRequest[] = [];
      const services = fiscalServices(env.db, world, sefinStub(calls));
      const emission = await previewAndEmit(services, world, sale.id);
      const [dps] = await env.db.select().from(s.nfseDps).where(eq(s.nfseDps.emissionId, emission.id));
      expect(['RESERVED', 'READY']).toContain(dps.status);
      await block(env.db, world.company);
      expect(await resolveActor(adminContextDatabaseOf(env.db).db, world.owner, world.company)).toBeNull(); // o titular ficou travado
      await drain(workerOf(services), async () => (await dpsOf(dps.id)).status === 'AUTHORIZED');
      expect(await dpsOf(dps.id)).toMatchObject({ status: 'AUTHORIZED', lastError: null });
      expect(await env.db.select().from(s.nfseDocuments).where(eq(s.nfseDocuments.dpsId, dps.id))).toHaveLength(1);
      expect(calls.filter((request) => request.path === '/nfse')).toHaveLength(1);
    });

    it('evento de cancelamento PENDING chega ao estado final', async () => {
      const world = await createWorld(env.db);
      const sale = await createConfirmedSale(env.db, world);
      const services = fiscalServices(env.db, world, sefinStub([]));
      const { document } = await emitAndAuthorize(services, world, sale.id);
      const event = await services.actions.requestCancellation(world.company, world.owner, document.id, randomUUID(), { reasonCode: '1', reasonText: 'Erro de digitação no valor', cancelSale: false });
      expect(event.status).toBe('PENDING');
      await block(env.db, world.company);
      const eventOf = async () => (await env.db.select().from(s.nfseDocumentEvents).where(eq(s.nfseDocumentEvents.id, event.id)))[0];
      await drain(workerOf(services), async () => (await eventOf()).status === 'REGISTERED');
      expect((await eventOf()).lastError ?? null).toBeNull();
    });

    it('emissão em transmissão (UNKNOWN) é reconciliada pelo worker e chega ao estado final', async () => {
      const world = await createWorld(env.db);
      const sale = await createConfirmedSale(env.db, world);
      const services = fiscalServices(env.db, world, lookupStub([], { send: 'TIMEOUT', foreign: false }));
      const emission = await previewAndEmit(services, world, sale.id);
      const [dps] = await env.db.select().from(s.nfseDps).where(eq(s.nfseDps.emissionId, emission.id));
      expect(await inJob(world.company, () => services.processor.process(world.company, dps.id))).toBe('UNKNOWN');
      expect((await dpsOf(dps.id)).status).toBe('UNKNOWN');
      await block(env.db, world.company);
      await env.db.update(s.nfseDps).set({ nextActionAt: null }).where(eq(s.nfseDps.id, dps.id));
      await env.db.update(s.integrationOutbox).set({ state: 'PENDING', availableAt: new Date(0) }).where(and(eq(s.integrationOutbox.topic, 'nfse.process'), eq(s.integrationOutbox.aggregateId, dps.id)));
      await drain(workerOf(services), async () => (await dpsOf(dps.id)).status === 'AUTHORIZED');
      expect(await dpsOf(dps.id)).toMatchObject({ status: 'AUTHORIZED' });
    });
  });

  describe('assistente do site (Passo 4, item 3)', () => {
    let owner: string, companyA: string, companyB: string;
    const ASK = { text: 'oi' };
    let seen: SupportLlmRequest[];

    beforeAll(async () => {
      const seed = await seedCompany(env.db, 'Site A');
      owner = seed.ownerId;
      companyA = seed.companyId;
      const [{ id }] = await env.db.insert(s.companies).values({ accountId: seed.accountId, tradeName: 'Site B' }).returning();
      companyB = id;
      await env.db.insert(s.companyUsers).values({ companyId: companyB, userId: owner, role: 'OWNER' });
      await seedExemptPlan(env.db, { accountId: seed.accountId, companyId: companyB, ownerId: owner });
      await block(env.db, companyB);
    });
    // O afterEach externo restaura os espiões; o modelo do site é refeito a cada teste.
    beforeEach(() => {
      seen = [];
      vi.spyOn(app.get<SupportLlmClient>(SUPPORT_LLM), 'respond').mockImplementation(async (request) => { seen.push(request); return { output: [], text: 'ok', toolCalls: [], usage: null }; });
    });

    const headers = async (companyId: string) => ({ authorization: `Bearer ${(await issueTokensAtCurrentVersion(app, owner)).accessToken}`, 'x-company-id': companyId });
    const toolNames = () => seen.at(-1)!.tools.map((tool) => tool.name);

    it('em B só leitura a conversa responde 200 e o modelo só recebe ferramentas de consulta', async () => {
      const response = await app.inject({ method: 'POST', url: '/support/conversation/messages', headers: await headers(companyB), payload: ASK });
      expect(response.statusCode).toBe(200);
      expect(toolNames().sort()).toEqual(['abrir_tela', 'buscar_ajuda', 'localizar_venda_para_emissao']);
      for (const name of ['gerar_relatorio_pdf', 'preparar_cadastro_cliente', 'preparar_cadastro_servico']) expect(toolNames()).not.toContain(name);
    });

    it('em A operacional o modelo recebe todas as ferramentas', async () => {
      const response = await app.inject({ method: 'POST', url: '/support/conversation/messages', headers: await headers(companyA), payload: ASK });
      expect(response.statusCode).toBe(200);
      expect(toolNames()).toEqual(expect.arrayContaining(['gerar_relatorio_pdf', 'preparar_cadastro_cliente', 'preparar_cadastro_servico']));
    });

    it('se o modelo pedir uma ferramenta de escrita ou arquivo em B, a execução responde a orientação de permissão', async () => {
      const actor = await resolveActor(adminContextDatabaseOf(env.db).db, owner, companyB);
      expect(actor?.access).toBe('READ_ONLY');
      const context = { companyId: companyB, userId: owner, actor: actor!, conversationId: randomUUID(), messageId: randomUUID() };
      const registry = app.get(SupportToolRegistry);
      for (const name of ['preparar_cadastro_cliente', 'preparar_cadastro_servico', 'gerar_relatorio_pdf']) {
        expect(await registry.run(context, name, '{}')).toEqual({ output: { ok: false, erro: NOT_ALLOWED_GUIDANCE }, blocks: [] });
      }
    });

    it('reset da conversa é permitido em B; confirmar ação continua escrita (403 COMPANY_READ_ONLY)', async () => {
      const reset = await app.inject({ method: 'POST', url: '/support/conversation/reset', headers: await headers(companyB) });
      expect(reset.statusCode).toBe(204);
      const confirm = await app.inject({ method: 'POST', url: `/support/actions/${randomUUID()}/confirm`, headers: await headers(companyB) });
      expect(confirm.statusCode).toBe(403);
      expect(confirm.json()).toMatchObject({ code: 'COMPANY_READ_ONLY' });
    });

    it('a confirmação no serviço revalida na transação: bloqueio depois do cartão recusa e a ação segue pendente', async () => {
      const seed = await seedCompany(env.db, 'Site C');
      const actor = await resolveActor(adminContextDatabaseOf(env.db).db, seed.ownerId, seed.companyId);
      const [conversation] = await env.db.insert(s.supportConversations).values({ companyId: seed.companyId, userId: seed.ownerId }).returning();
      const [message] = await env.db.insert(s.supportMessages).values({ conversationId: conversation.id, companyId: seed.companyId, role: 'assistant', blocks: [] }).returning();
      const draft = { companyId: seed.companyId, userId: seed.ownerId, actor: actor!, conversationId: conversation.id, messageId: message.id };
      const actions = app.get(SupportActionsService);
      const block1 = await asCompany(seed.companyId, seed.ownerId, () => actions.prepare(draft, 'CREATE_CUSTOMER', { name: 'Cliente do site' }));
      await env.db.update(s.supportMessages).set({ blocks: [block1] }).where(eq(s.supportMessages.id, message.id));
      // Outra empresa operacional mantém o titular destravado; só a do cartão passa a só leitura.
      const sibling = await env.db.insert(s.companies).values({ accountId: seed.accountId, tradeName: 'Site C irmã' }).returning();
      await env.db.insert(s.companyUsers).values({ companyId: sibling[0].id, userId: seed.ownerId, role: 'OWNER' });
      await seedExemptPlan(env.db, { accountId: seed.accountId, companyId: sibling[0].id, ownerId: seed.ownerId });
      await block(env.db, seed.companyId);
      await expect(asCompany(seed.companyId, seed.ownerId, () => actions.confirm(draft, block1.actionId))).rejects.toMatchObject({ response: { code: 'COMPANY_READ_ONLY' } });
      const [row] = await env.db.select().from(s.supportActions).where(eq(s.supportActions.id, block1.actionId));
      expect(row.status).toBe('PENDING');
      expect(await env.db.select().from(s.customers).where(and(eq(s.customers.companyId, seed.companyId), eq(s.customers.name, 'Cliente do site')))).toHaveLength(0);
    });
  });
});
