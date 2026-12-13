// Despacho WAHA com o MIME do documento (Spec Nero XMLs D11, T5): ZIP como zip, PDF antigo sem tipo como PDF, tipo desconhecido terminal.
import { adminContextDatabaseOf } from './helpers/crm-test-env.js';
import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as s from '@gestaonf/database/schema';
import { TurnScope } from '../src/assistant/company-scope.js';
import { WahaPdfStagingService } from '../src/assistant/documents/waha-pdf-staging.service.js';
import type { DatabaseService } from '../src/database/database.module.js';
import { WahaDeliveryService } from '../src/whatsapp/waha-delivery.service.js';
import type { WahaClient } from '../src/whatsapp/waha.client.js';
import { WhatsAppConnectionService } from '../src/whatsapp/whatsapp-connection.service.js';
import type { OutboundOps, OutboundRow, SendJob } from '../src/whatsapp/whatsapp-delivery.types.js';
import type { OutboundDocument, OutboundMimeType } from '../src/whatsapp/whatsapp-outbound.service.js';
import { createMultiCompanyKit, type MultiCompanyKit } from './helpers/nero-multicompany-kit.js';

let kit: MultiCompanyKit;
beforeAll(async () => { kit = await createMultiCompanyKit(); }, 60_000);
afterAll(async () => { await kit?.close(); });

type SentFile = { mimetype: string; filename: string; data: string };
/** Interrompe o despacho logo depois de capturar o arquivo: o que importa aqui é o que iria ao WAHA. */
const STOP = 'PARAR_APOS_CAPTURA';

/** Arquivo preparado de verdade (staging cifrado) e saída enfileirada pelo caminho real, na empresa A. */
async function prepared(fileName: string, mimeType: OutboundMimeType, stored: 'KEEP' | 'OMIT') {
  const A = kit.companies.A;
  const eligible = (await kit.links.eligibleCompanies(kit.link.id, kit.ownerId)).filter((c) => c.companyId === A.companyId);
  const conversation = await kit.conversations.resumeOrOpen({ id: kit.link.id, userId: kit.link.userId }, eligible);
  const scope = TurnScope.create(adminContextDatabaseOf(kit.db).db, eligible, { channel: 'WHATSAPP', confirmation: 'TEXT', userId: kit.ownerId, linkId: kit.link.id, conversationId: conversation.id, runId: randomUUID() }, null);
  const ctx = await scope.context(scope.companies[0]);
  if (!ctx) throw new Error('Contexto da empresa A indisponível');
  const uploaded = await kit.delivery.upload(ctx, { bytes: Buffer.from('PK-bytes'), fileName, mimeType });
  if (!('kind' in uploaded)) throw new Error('Esperado arquivo preparado do WAHA');
  expect(uploaded.mimeType).toBe(mimeType);
  // OMIT simula uma saída gravada antes do campo mimeType (compatibilidade da D11).
  const document: OutboundDocument = stored === 'KEEP' ? { kind: 'WAHA_STAGED', stagingId: uploaded.stagingId, fileName, mimeType } : { kind: 'WAHA_STAGED', stagingId: uploaded.stagingId, fileName };
  const enqueued = await kit.outboundService.enqueueDocument({ connectionId: kit.link.connectionId, recipientId: kit.link.senderId, chatId: `${kit.link.senderId}@c.us`, body: 'legenda',
    logicalKey: `k-${randomUUID()}`, linkId: kit.link.id, companyId: A.companyId, companyLinkId: A.companyLinkId, conversationId: conversation.id, document });
  if (!enqueued) throw new Error('Saída não criada');
  const id: string = enqueued;
  const [row] = await kit.db.select().from(s.whatsappOutboundMessages).where(eq(s.whatsappOutboundMessages.id, id));
  const [outbox] = await kit.db.select().from(s.integrationOutbox).where(eq(s.integrationOutbox.aggregateId, id));
  const message: OutboundRow = { ...row, provider: 'WAHA', phoneNumberId: null };
  const job: SendJob = { outboundMessageId: id, outboxId: outbox.id, attemptsMade: 0, maxAttempts: 3 };
  return { message, job };
}

function wahaAccountId(connections: WhatsAppConnectionService) {
  const config = connections.config();
  if (config.provider !== 'WAHA') throw new Error('Ambiente de teste sem WAHA configurado');
  return config.accountId;
}

/** Serviço real com WAHA falso: sessão pronta e sendFile que só captura os argumentos. */
function delivery(captured: SentFile[]) {
  const database = { db: kit.db } as unknown as DatabaseService;
  const connections = new WhatsAppConnectionService(database);
  const waha = {
    getSession: async () => ({ status: 'WORKING', accountId: wahaAccountId(connections) }),
    sendFile: async (_chatId: string, file: SentFile) => { captured.push(file); throw new Error(STOP); },
  } as unknown as WahaClient;
  return new WahaDeliveryService(database, waha, kit.links, connections, new WahaPdfStagingService(database));
}
const ops: OutboundOps = { cancel: async (reason) => { throw new Error(`cancel:${reason}`); }, complete: async () => undefined };

describe('WAHA despacha com o MIME do documento (D11)', () => {
  it('ZIP sai como application/zip com o nome do arquivo', async () => {
    const captured: SentFile[] = [];
    const { message, job } = await prepared('XMLs-1-2026-11.zip', 'application/zip', 'KEEP');
    await expect(delivery(captured).deliver(job, message, ops)).rejects.toThrow(STOP);
    expect(captured).toHaveLength(1);
    expect(captured[0]).toMatchObject({ mimetype: 'application/zip', filename: 'XMLs-1-2026-11.zip' });
  });

  it('PDF gravado sem mimeType (saída antiga) sai como application/pdf', async () => {
    const captured: SentFile[] = [];
    const { message, job } = await prepared('relatorio.pdf', 'application/pdf', 'OMIT');
    expect(message.document && 'mimeType' in message.document).toBe(false);
    await expect(delivery(captured).deliver(job, message, ops)).rejects.toThrow(STOP);
    expect(captured[0]).toMatchObject({ mimetype: 'application/pdf', filename: 'relatorio.pdf' });
  });

  it('tipo fora da lista: terminal WAHA_DOCUMENT_UNSUPPORTED, sem sendFile, e o arquivo preparado é apagado', async () => {
    const captured: SentFile[] = [];
    const { message, job } = await prepared('a.pdf', 'application/pdf', 'OMIT');
    // Gravado direto, sem passar por enqueueDocument (que recusaria): é a defesa do despacho.
    const bad = { ...message, document: { ...message.document, mimeType: 'application/x-msdownload' } } as unknown as OutboundRow;
    await expect(delivery(captured).deliver(job, bad, ops)).rejects.toThrow('WAHA_DOCUMENT_UNSUPPORTED');
    expect(captured).toHaveLength(0);
    const [after] = await kit.db.select().from(s.whatsappOutboundMessages).where(eq(s.whatsappOutboundMessages.id, message.id));
    expect(after).toMatchObject({ status: 'FAILED', failureReason: 'WAHA_DOCUMENT_UNSUPPORTED' });
    const stagingId = (message.document as { stagingId: string }).stagingId;
    const [staged] = await kit.db.select().from(s.whatsappWahaPdfStaging).where(eq(s.whatsappWahaPdfStaging.id, stagingId));
    expect(staged).toMatchObject({ payload: null, clearedReason: 'OUTCOME' });
  });
});
