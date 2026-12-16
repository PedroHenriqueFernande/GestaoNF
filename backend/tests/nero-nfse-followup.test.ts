// Varredor do acompanhamento fiscal do Nero (Spec Nero NFS-e 9.3 e 10, T8). Banco real; SEFIN simulada; tempo pelo parâmetro `now`.
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { and, eq, like } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import * as s from '@gestaonf/database/schema';
import { NeroDocumentDelivery } from '../src/assistant/documents/document-delivery.js';
import { WahaPdfStagingService, WahaStagingError } from '../src/assistant/documents/waha-pdf-staging.service.js';
import type { ExecutionContext } from '../src/assistant/execution-context.js';
import type { OutboundMimeType } from '../src/whatsapp/whatsapp-outbound.service.js';
import { NeroNfseFollowupService } from '../src/assistant/fiscal/nfse-followup.service.js';
import { NeroRetentionService } from '../src/assistant/nero-retention.service.js';
import { NFSE_TEXT } from '../src/assistant/nfse-texts.js';
import { createConfirmedSale, createIsolatedDatabase, createWorld, emitAndAuthorize, inJob, allowLegacyMultipleServices, seedEmission, type TestDb } from './nfse-fixtures.js';
import { RecordingDelivery, proposed } from './helpers/nero-xml-kit.js';
import { nfseNero } from './helpers/nero-nfse-kit.js';

// Emissão real contra o banco e a SEFIN simulada: sob a suíte inteira em paralelo passa dos 5 s padrão (mesma razão de nfse-production.test.ts).
vi.setConfig({ testTimeout: 30_000 });

let database: Awaited<ReturnType<typeof createIsolatedDatabase>>;
let db: TestDb;
beforeAll(async () => {
  vi.stubEnv('NERO_WAHA_PDF_KEY', Buffer.alloc(32, 7).toString('base64'));
  vi.stubEnv('NERO_WAHA_PDF_KEY_ID', 'teste');
  database = await createIsolatedDatabase('nero_nfse_followup'); db = database.db; });
afterAll(async () => { vi.unstubAllEnvs(); await database?.drop(); });

const later = (seconds: number) => new Date(Date.now() + seconds * 1000);
/** Entrega real (PDF preparado e cifrado no banco, ligado à saída no enfileiramento), que também registra o que foi pedido. */
class StagedDelivery extends NeroDocumentDelivery {
  readonly files: { bytes: Buffer; fileName: string; mimeType: OutboundMimeType }[] = [];
  constructor(db: TestDb) { super({ db } as never, undefined as never, new WahaPdfStagingService({ db })); }
  override async upload(ctx: ExecutionContext, file: { bytes: Buffer; fileName: string; mimeType: OutboundMimeType }) {
    this.files.push(file);
    return super.upload(ctx, file);
  }
}
class ClosedDelivery extends RecordingDelivery {
  override async upload(): Promise<never> { throw new WahaStagingError('UNAVAILABLE'); }
}

async function setup(delivery: StagedDelivery | RecordingDelivery = new StagedDelivery(db)) {
  const world = await createWorld(db);
  const nero = await nfseNero(db, world, { delivery });
  const ctx = await nero.context();
  const sweeper = new NeroNfseFollowupService(nero.fiscal.workerDatabase, nero.outbound, nero.conversations, delivery);
  const confirm = async (tool: string, args: Record<string, unknown>) => {
    const p = proposed(await nero.actions.propose(ctx, [{ tool, args }]));
    expect(await nero.actions.confirm(p.actionId, ctx)).toMatchObject({ status: 'EXECUTED', followups: true });
    const [row] = await db.select().from(s.neroNfseFollowups).where(eq(s.neroNfseFollowups.assistantActionId, p.actionId));
    return { followup: row, actionId: p.actionId };
  };
  const emitted = async (sale: { orderCode: string }) => {
    const { followup, actionId } = await confirm('emitir_nfse', { numero_pedido: sale.orderCode });
    return { followup, actionId, emissionId: followup.emissionRequestId! };
  };
  const messages = (followupId: string) => db.select().from(s.whatsappOutboundMessages).where(like(s.whatsappOutboundMessages.logicalKey, `nero-nfse:${followupId}:%`));
  const state = async (followupId: string) => (await db.select().from(s.neroNfseFollowups).where(eq(s.neroNfseFollowups.id, followupId)))[0];
  const history = (conversationId: string) => db.select().from(s.neroMessages).where(and(eq(s.neroMessages.conversationId, conversationId), eq(s.neroMessages.role, 'ASSISTANT')));
  return { world, nero, ctx, sweeper, delivery, confirm, emitted, messages, state, history };
}

describe('aviso final (RN22, RN25, M1 a M7b)', () => {
  it('autorizada: PDF com a legenda M1 e sufixo de homologação; DONE/AUTHORIZED; histórico', async () => {
    const { world, nero, sweeper, delivery, emitted, messages, state, history } = await setup();
    const sale = await createConfirmedSale(db, world);
    const { followup, emissionId } = await emitted(sale);
    await nero.authorize(emissionId);
    await sweeper.sweep(later(61));
    const [message] = await messages(followup.id);
    const [document] = await db.select().from(s.nfseDocuments).innerJoin(s.nfseDps, eq(s.nfseDps.id, s.nfseDocuments.dpsId)).where(eq(s.nfseDps.emissionId, emissionId));
    expect(message).toMatchObject({ messageType: 'DOCUMENT', logicalKey: `nero-nfse:${followup.id}:final`, body: `✅ NFS-e ${document.nfse_documents.number} do pedido ${sale.orderCode} autorizada na Empresa Teste.${NFSE_TEXT.homologationSuffix}` });
    expect(delivery.files).toMatchObject([{ fileName: `nfse-pedido-${sale.orderCode}.pdf` }]);
    expect(await state(followup.id)).toMatchObject({ status: 'DONE', outcome: 'AUTHORIZED', closedAt: expect.any(Date) });
    expect((await history(followup.conversationId)).at(-1)?.content).toBe(message.body);
  });

  it('conversa fechada (D3): sem PDF, texto com o sufixo', async () => {
    const { world, nero, sweeper, emitted, messages } = await setup(new ClosedDelivery());
    const sale = await createConfirmedSale(db, world);
    const { followup, emissionId } = await emitted(sale);
    await nero.authorize(emissionId);
    await sweeper.sweep(later(61));
    const [closed] = await messages(followup.id);
    expect(closed.messageType).toBe('TEXT');
    expect(closed.body.endsWith(NFSE_TEXT.noPdfSuffix)).toBe(true);
  });

  it('parcial (M4) e recusada (M5)', async () => {
    const { world, nero, sweeper, emitted, messages, state } = await setup();
    const two = await createConfirmedSale(db, world, [{ serviceId: world.service.id, amount: '60.00' }, { serviceId: world.secondService.id, amount: '40.00' }]);
    allowLegacyMultipleServices(nero.fiscal.previews);
    const partial = await emitted(two);
    const dps = await db.select().from(s.nfseDps).where(eq(s.nfseDps.emissionId, partial.emissionId)).orderBy(s.nfseDps.dpsNumber);
    await inJob(world.company, () => nero.fiscal.processor.process(world.company, dps[0].id));
    await db.update(s.nfseDps).set({ status: 'REJECTED', lastError: 'E0310 Código de tributação inválido' }).where(eq(s.nfseDps.id, dps[1].id));
    await sweeper.sweep(later(61));
    expect((await messages(partial.followup.id))[0].body).toContain('foi autorizada, mas parte dos serviços não foi. Motivo: E0310 Código de tributação inválido');
    expect(await state(partial.followup.id)).toMatchObject({ outcome: 'PARTIAL' });
    const one = await createConfirmedSale(db, world);
    const rejected = await emitted(one);
    await db.update(s.nfseDps).set({ status: 'REJECTED', lastError: 'E0001 Recusa de teste' }).where(eq(s.nfseDps.emissionId, rejected.emissionId));
    await sweeper.sweep(later(61));
    expect(await messages(rejected.followup.id)).toMatchObject([{ messageType: 'TEXT', body: `⚠️ A NFS-e do pedido ${one.orderCode} não foi autorizada na Empresa Teste. Motivo: E0001 Recusa de teste` }]);
    expect(await state(rejected.followup.id)).toMatchObject({ status: 'DONE', outcome: 'REJECTED' });
  });

  it('substituta (M3), cancelada (M7) e cancelamento recusado (M7b)', async () => {
    const { world, nero, sweeper, confirm, messages, state } = await setup();
    const sale = await createConfirmedSale(db, world);
    const { document } = await emitAndAuthorize(nero.fiscal, world, sale.id);
    const p = proposed(await nero.actions.propose(await nero.context(), [
      { tool: 'corrigir_nfse', args: { numero_pedido: sale.orderCode, motivo: 'OUTROS', justificativa: 'Descrição do serviço saiu errada' } },
      { tool: 'emitir_nfse', args: { numero_pedido: sale.orderCode } }]));
    await nero.actions.confirm(p.actionId, await nero.context());
    const [sub] = await db.select().from(s.neroNfseFollowups).where(eq(s.neroNfseFollowups.assistantActionId, p.actionId));
    await nero.authorize(sub.emissionRequestId!);
    await sweeper.sweep(later(61));
    expect((await messages(sub.id))[0].body).toContain(`do pedido ${sale.orderCode} autorizada na Empresa Teste. A nota ${document.number} foi substituída.`);
    const other = await createConfirmedSale(db, world);
    const { document: note } = await emitAndAuthorize(nero.fiscal, world, other.id);
    const cancel = await confirm('cancelar_nfse', { numero_pedido: other.orderCode, numero_nota: null, motivo: 'ERRO_EMISSAO', justificativa: 'Valor do serviço lançado errado' });
    await db.update(s.nfseDocumentEvents).set({ status: 'REGISTERED' }).where(eq(s.nfseDocumentEvents.id, cancel.followup.documentEventId!));
    await sweeper.sweep(later(61));
    expect(await messages(cancel.followup.id)).toMatchObject([{ messageType: 'TEXT', body: `✅ NFS-e ${note.number} do pedido ${other.orderCode} cancelada na Empresa Teste.` }]);
    expect(await state(cancel.followup.id)).toMatchObject({ outcome: 'CANCELLED' });
    const third = await createConfirmedSale(db, world);
    const { document: kept } = await emitAndAuthorize(nero.fiscal, world, third.id);
    const refused = await confirm('cancelar_nfse', { numero_pedido: third.orderCode, numero_nota: null, motivo: 'OUTROS', justificativa: 'Cliente desistiu do serviço' });
    await db.update(s.nfseDocumentEvents).set({ status: 'REJECTED', lastError: 'E1235 Prazo encerrado' }).where(eq(s.nfseDocumentEvents.id, refused.followup.documentEventId!));
    await sweeper.sweep(later(61));
    expect((await messages(refused.followup.id))[0].body).toBe(`⚠️ O cancelamento da NFS-e ${kept.number} do pedido ${third.orderCode} foi recusado. Motivo: E1235 Prazo encerrado`);
    expect(await state(refused.followup.id)).toMatchObject({ outcome: 'CANCEL_REJECTED' });
  });
});

describe('espera, prazo, acesso e concorrência (RN23, RN24, RN26, D22)', () => {
  it('M8 uma vez aos 60 s; M9 às 24 h encerra EXPIRED', async () => {
    const { world, sweeper, emitted, messages, state } = await setup();
    const sale = await createConfirmedSale(db, world);
    const { followup } = await emitted(sale);
    await sweeper.sweep(later(30));
    expect(await messages(followup.id)).toHaveLength(0);
    await sweeper.sweep(later(61));
    await sweeper.sweep(later(120));
    expect((await messages(followup.id)).map((m) => m.logicalKey)).toEqual([`nero-nfse:${followup.id}:waiting`]);
    await sweeper.sweep(later(86_401));
    expect((await messages(followup.id)).map((m) => m.logicalKey).sort()).toEqual([`nero-nfse:${followup.id}:expired`, `nero-nfse:${followup.id}:waiting`]);
    expect(await state(followup.id)).toMatchObject({ status: 'EXPIRED', outcome: 'EXPIRED' });
  });

  it('permissão revogada: encerra sem mensagem (ACCESS_REVOKED)', async () => {
    const { world, nero, sweeper, emitted, messages, state } = await setup();
    const sale = await createConfirmedSale(db, world);
    const { followup, emissionId } = await emitted(sale);
    await nero.authorize(emissionId);
    await db.update(s.whatsappLinkCompanies).set({ status: 'REVOKED', revokedAt: new Date() }).where(eq(s.whatsappLinkCompanies.id, followup.companyLinkId));
    await sweeper.sweep(later(61));
    expect(await messages(followup.id)).toHaveLength(0);
    expect(await state(followup.id)).toMatchObject({ status: 'CANCELED', outcome: 'ACCESS_REVOKED' });
  });

  it('vínculo do WhatsApp revogado: encerra sem mensagem, mesmo no aviso de espera', async () => {
    const { world, sweeper, emitted, messages, state } = await setup();
    const sale = await createConfirmedSale(db, world);
    const { followup } = await emitted(sale);
    await db.update(s.whatsappLinks).set({ status: 'REVOKED', revokedAt: new Date() }).where(eq(s.whatsappLinks.id, followup.linkId));
    await sweeper.sweep(later(61));
    expect(await messages(followup.id)).toHaveLength(0);
    expect(await state(followup.id)).toMatchObject({ status: 'CANCELED', outcome: 'ACCESS_REVOKED', closedAt: expect.any(Date) });
  });

  it('dois varredores ao mesmo tempo: uma mensagem só', async () => {
    const { world, nero, sweeper, delivery, emitted, messages } = await setup();
    const other = new NeroNfseFollowupService(nero.fiscal.workerDatabase, nero.outbound, nero.conversations, delivery);
    const sale = await createConfirmedSale(db, world);
    const { followup, emissionId } = await emitted(sale);
    await nero.authorize(emissionId);
    await Promise.all([sweeper.sweep(later(61)), other.sweep(later(61))]);
    expect(await messages(followup.id)).toHaveLength(1);
  });

  it('predecessor: a resposta da confirmação quando existe; sem ela, espera até 60 s', async () => {
    const { world, nero, sweeper, emitted, messages } = await setup();
    const sale = await createConfirmedSale(db, world);
    const { followup, actionId, emissionId } = await emitted(sale);
    await nero.authorize(emissionId);
    await sweeper.sweep(later(5));
    expect(await messages(followup.id)).toHaveLength(0);
    const replyKey = `nero-action:${actionId}:${followup.originInboxEventId}`;
    await nero.outbound.enqueueText({ connectionId: nero.channel.connectionId, recipientId: nero.channel.senderId, logicalKey: replyKey, body: 'Pronto' });
    await sweeper.sweep(later(5));
    const [message] = await messages(followup.id);
    const [outbox] = await db.select().from(s.integrationOutbox).where(eq(s.integrationOutbox.aggregateId, message.id));
    expect(outbox.payload).toMatchObject({ predecessorLogicalKey: replyKey });
  });
});

describe('retenção dos acompanhamentos (30 dias)', () => {
  it('apaga só os encerrados há mais de 30 dias; pendentes e recentes ficam', async () => {
    const { world, nero, sweeper, emitted, state } = await setup();
    // A empresa fica travada enquanto há emissão pendente: cada uma é autorizada antes de pedir a seguinte.
    const old = await emitted(await createConfirmedSale(db, world));
    await nero.authorize(old.emissionId);
    const recent = await emitted(await createConfirmedSale(db, world));
    await nero.authorize(recent.emissionId);
    const pending = await emitted(await createConfirmedSale(db, world));
    await sweeper.sweep(later(61));
    await db.update(s.neroNfseFollowups).set({ closedAt: new Date(Date.now() - 31 * 86_400_000) }).where(eq(s.neroNfseFollowups.id, old.followup.id));
    const report = await new NeroRetentionService(nero.fiscal.database, nero.conversations).run();
    expect(report.nfseFollowups).toBe(1);
    expect(await state(old.followup.id)).toBeUndefined();
    expect(await state(recent.followup.id)).toMatchObject({ status: 'DONE' });
    expect(await state(pending.followup.id)).toMatchObject({ status: 'PENDING' });
  });
});

describe('falha permanente (RN25, RN26a)', () => {
  it('PDF que não pode ser gerado: aviso em texto com o sufixo, DONE', async () => {
    const { world, sweeper, emitted, messages, state } = await setup();
    const { followup, emissionId } = await emitted(await createConfirmedSale(db, world));
    // XML oficial inválido (o mesmo da fixture seedEmission): a DPS fica autorizada, mas o DANFSe não pode ser gerado.
    const [dps] = await db.select().from(s.nfseDps).where(eq(s.nfseDps.emissionId, emissionId));
    await db.update(s.nfseDps).set({ status: 'AUTHORIZED' }).where(eq(s.nfseDps.id, dps.id));
    await db.insert(s.nfseDocuments).values({ companyId: world.company, dpsId: dps.id, environment: 'HOMOLOGATION', accessKey: `${randomUUID().replace(/-/g, '')}000000000000000000`.slice(0, 50),
      number: '777', officialXml: '<NFSe/>', xmlSha256: 'a'.repeat(64), authorizedAt: new Date() });
    await sweeper.sweep(later(61));
    const [message] = await messages(followup.id);
    expect(message.messageType).toBe('TEXT');
    expect(message.body.endsWith(NFSE_TEXT.noPdfSuffix)).toBe(true);
    expect(await state(followup.id)).toMatchObject({ status: 'DONE', outcome: 'AUTHORIZED' });
  });

  it('origem sem remetente: encerra FAILED sem mensagem e sem staging', async () => {
    const { world, nero, sweeper, delivery, emitted, messages, state } = await setup(new RecordingDelivery());
    const { followup, emissionId } = await emitted(await createConfirmedSale(db, world));
    await nero.authorize(emissionId);
    await db.update(s.whatsappInboxEvents).set({ senderId: null, senderResolution: 'UNRESOLVED' }).where(eq(s.whatsappInboxEvents.id, followup.originInboxEventId));
    await sweeper.sweep(later(61));
    expect(await messages(followup.id)).toHaveLength(0);
    expect((delivery as RecordingDelivery).files).toHaveLength(0);
    expect(await state(followup.id)).toMatchObject({ status: 'CANCELED', outcome: 'FAILED', closedAt: expect.any(Date) });
  });

  it('20 linhas com erro persistente encerram na quinta falha e deixam a mais nova seguir', async () => {
    const { world, sweeper, emitted, state } = await setup(new RecordingDelivery());
    const template = (await emitted(await createConfirmedSale(db, world))).followup;
    await db.update(s.nfseDps).set({ status: 'REJECTED', lastError: 'E0001 Recusa de teste' }).where(eq(s.nfseDps.emissionId, template.emissionRequestId!));
    // Mais antigas que qualquer pendente deixada por outros testes do arquivo: as 20 enchem o lote sozinhas.
    const poison: string[] = [];
    for (let i = 0; i < 20; i++) {
      const sale = await createConfirmedSale(db, world);
      const { emission } = await seedEmission(db, world, sale, { dpsStatus: 'REJECTED', number: 900 + i });
      const { id: _id, createdAt: _created, ...base } = template;
      const [row] = await db.insert(s.neroNfseFollowups).values({ ...base, emissionRequestId: emission.id, createdAt: new Date(Date.UTC(2020, 0, 1) + i * 1000) }).returning();
      poison.push(row.id);
    }
    type Internals = { facts(row: { id: string }): Promise<unknown> };
    const internals = NeroNfseFollowupService.prototype as unknown as Internals;
    const original = internals.facts;
    const spy = vi.spyOn(internals, 'facts').mockImplementation(function (this: Internals, row) {
      if (poison.includes(row.id)) throw new Error('falha persistente simulada');
      return original.call(this, row);
    });
    try {
      for (let tick = 0; tick < 4; tick++) await sweeper.sweep(later(61));
      expect(await state(template.id)).toMatchObject({ status: 'PENDING' });
      expect(await state(poison[0])).toMatchObject({ status: 'PENDING', failures: 4 });
      await sweeper.sweep(later(61));
      for (const id of poison) expect(await state(id)).toMatchObject({ status: 'CANCELED', outcome: 'FAILED', failures: 5 });
      await sweeper.sweep(later(61));
      expect(await state(template.id)).toMatchObject({ status: 'DONE', outcome: 'REJECTED' });
    } finally { spy.mockRestore(); }
  });
});
