import { asCompany } from './rls/context-kit.js';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { ConflictException, ForbiddenException } from '@nestjs/common';
import { and, eq, inArray, sql } from 'drizzle-orm';
import * as s from '@gestaonf/database/schema';
import { NFSE_CANCEL_SALE_PERMISSION_MESSAGE } from '@gestaonf/permissions';
import { SalesService } from '../src/sales/sales.service.js';
import { saleFiscalState } from '../src/fiscal/sale-fiscal-state.js';
import { NationalTransportError } from '../src/fiscal/nfse-national.client.js';
import { seedMember } from './helpers/crm-test-env.js';
import { cancelNote, createConfirmedSale, createIsolatedDatabase, createWorld, COMPETENCE, emitAndAuthorize, fiscalServices, paymentsService, preserveFiscalEnv, previewAndEmit, allowLegacyMultipleServices, type NationalCall, inJob, nfseWorkerOf, saleCancellationService, salesService, sefinStub, seedEmission, setCompanySetting, type SefinRequest, type TestDb, type World } from './nfse-fixtures.js';

let env: Awaited<ReturnType<typeof createIsolatedDatabase>>;
let db: TestDb;
let restoreEnv: () => void;
beforeAll(async () => { env = await createIsolatedDatabase('nfse_sale_cancel'); db = env.db; });
afterAll(async () => { await env?.drop(); });
beforeEach(() => { restoreEnv = preserveFiscalEnv(); });
afterEach(() => { restoreEnv(); vi.restoreAllMocks(); });

/** Empresa com uma venda confirmada e uma NFS-e autorizada em homologação. */
async function authorizedSale(options: { cancelSale: boolean; lines?: Array<{ serviceId: string; amount: string }> }) {
  const world = await createWorld(db);
  await setCompanySetting(db, world.company, { cancelSaleOnNfseCancel: options.cancelSale });
  const sale = await createConfirmedSale(db, world, options.lines);
  const calls: SefinRequest[] = [];
  const services = fiscalServices(db, world, sefinStub(calls));
  const { document } = await emitAndAuthorize(services, world, sale.id);
  return { world, sale, services, document: document! };
}
const cancelInput = (cancelSale: boolean) => ({ reasonCode: '1' as const, reasonText: 'Erro de digitação no valor', cancelSale });
const errorOf = (promise: Promise<unknown>) => promise.then(() => { throw new Error('esperava erro'); }, (error: unknown) => error);

describe('pedido de cancelamento: retrato e permissão (T9, T19)', () => {
  it('T9: retrato diferente da configuração dá 409 e nada é gravado; igual grava cancel_sale', async () => {
    const { world, services, document } = await authorizedSale({ cancelSale: true });
    const error = await errorOf(services.actions.requestCancellation(world.company, world.owner, document.id, randomUUID(), cancelInput(false)));
    expect(error).toBeInstanceOf(ConflictException);
    expect((error as ConflictException).getResponse()).toMatchObject({ code: 'SALE_CANCEL_SETTING_CHANGED', message: 'A opção "Cancelar nota cancela venda" foi alterada. Revise o aviso e confirme novamente.' });
    expect(await db.select().from(s.nfseDocumentEvents).where(eq(s.nfseDocumentEvents.documentId, document.id))).toHaveLength(0);
    const event = await services.actions.requestCancellation(world.company, world.owner, document.id, randomUUID(), cancelInput(true));
    expect(event).toMatchObject({ cancelSale: true, saleEffect: null, saleEffectAt: null });
  });

  it('T9: replay com a mesma chave devolve o evento mesmo se a chave mudou depois; outro retrato com a mesma chave é recusado', async () => {
    const { world, services, document } = await authorizedSale({ cancelSale: false });
    const key = randomUUID();
    const first = await services.actions.requestCancellation(world.company, world.owner, document.id, key, cancelInput(false));
    await setCompanySetting(db, world.company, { cancelSaleOnNfseCancel: true });
    expect((await services.actions.requestCancellation(world.company, world.owner, document.id, key, cancelInput(false))).id).toBe(first.id);
    expect(await errorOf(services.actions.requestCancellation(world.company, world.owner, document.id, key, cancelInput(true)))).toBeInstanceOf(ConflictException);
  });

  it('T19: chave ligada e membro sem sales.delete/finance.reverse: 403 com a mensagem do D17; o 409 do retrato vem antes', async () => {
    const { world, services, document } = await authorizedSale({ cancelSale: true });
    const member = await seedMember(db, { accountId: world.actor.accountId, companyId: world.company }, 'COLLABORATOR', ['sales.access', 'sales.nfse_cancel']);
    const conflict = await errorOf(asCompany(world.company, member, () => services.actions.requestCancellation(world.company, member, document.id, randomUUID(), cancelInput(false))));
    expect((conflict as ConflictException).getResponse()).toMatchObject({ code: 'SALE_CANCEL_SETTING_CHANGED' });
    const denied = await errorOf(asCompany(world.company, member, () => services.actions.requestCancellation(world.company, member, document.id, randomUUID(), cancelInput(true))));
    expect(denied).toBeInstanceOf(ForbiddenException);
    expect((denied as ForbiddenException).getResponse()).toEqual({ statusCode: 403, code: 'NFSE_CANCEL_SALE_PERMISSION_REQUIRED', message: NFSE_CANCEL_SALE_PERMISSION_MESSAGE });
    expect(await db.select().from(s.nfseDocumentEvents).where(eq(s.nfseDocumentEvents.documentId, document.id))).toHaveLength(0);
  });

  it('T19: sem finance.reverse (com sales.delete) também é 403; com as três permissões, 200', async () => {
    const { world, services, document } = await authorizedSale({ cancelSale: true });
    const noReverse = await seedMember(db, { accountId: world.actor.accountId, companyId: world.company }, 'COLLABORATOR', ['sales.access', 'sales.nfse_cancel', 'sales.delete']);
    expect(await errorOf(asCompany(world.company, noReverse, () => services.actions.requestCancellation(world.company, noReverse, document.id, randomUUID(), cancelInput(true))))).toBeInstanceOf(ForbiddenException);
    const full = await seedMember(db, { accountId: world.actor.accountId, companyId: world.company }, 'COLLABORATOR', ['sales.access', 'sales.nfse_cancel', 'sales.delete', 'finance.access', 'finance.reverse']);
    expect((await asCompany(world.company, full, () => services.actions.requestCancellation(world.company, full, document.id, randomUUID(), cancelInput(true)))).cancelSale).toBe(true);
  });

  const deniedBody = { statusCode: 403, code: 'NFSE_CANCEL_SALE_PERMISSION_REQUIRED', message: NFSE_CANCEL_SALE_PERMISSION_MESSAGE };

  it('T19: sem sales.delete (com finance.reverse) é 403 com a mensagem exata, sem evento e sem outbox', async () => {
    const { world, services, document } = await authorizedSale({ cancelSale: true });
    const member = await seedMember(db, { accountId: world.actor.accountId, companyId: world.company }, 'COLLABORATOR', ['sales.access', 'sales.nfse_cancel', 'finance.access', 'finance.reverse']);
    const denied = await errorOf(asCompany(world.company, member, () => services.actions.requestCancellation(world.company, member, document.id, randomUUID(), cancelInput(true))));
    expect(denied).toBeInstanceOf(ForbiddenException);
    expect((denied as ForbiddenException).getResponse()).toEqual(deniedBody);
    expect(await db.select().from(s.nfseDocumentEvents).where(eq(s.nfseDocumentEvents.documentId, document.id))).toHaveLength(0);
    expect(await db.select().from(s.integrationOutbox).where(and(eq(s.integrationOutbox.topic, 'nfse.event'), sql`${s.integrationOutbox.payload}->>'companyId' = ${world.company}`))).toHaveLength(0);
  });

  it('T19: o 403 vale também para a nota que NÃO é a última de uma venda com duas notas', async () => {
    const world = await createWorld(db);
    await setCompanySetting(db, world.company, { cancelSaleOnNfseCancel: true });
    const sale = await createConfirmedSale(db, world, [{ serviceId: world.service.id, amount: '60.00' }, { serviceId: world.secondService.id, amount: '40.00' }]);
    const services = fiscalServices(db, world, sefinStub([]));
    allowLegacyMultipleServices(services.previews);
    const emission = await previewAndEmit(services, world, sale.id);
    const dpsRows = await db.select().from(s.nfseDps).where(eq(s.nfseDps.emissionId, emission.id));
    for (const dps of dpsRows) expect(await inJob(world.company, () => services.processor.process(world.company, dps.id))).toBe('DONE');
    const [noteA, noteB] = await db.select().from(s.nfseDocuments).where(inArray(s.nfseDocuments.dpsId, dpsRows.map(d => d.id)));
    const noDelete = await seedMember(db, { accountId: world.actor.accountId, companyId: world.company }, 'COLLABORATOR', ['sales.access', 'sales.nfse_cancel', 'finance.access', 'finance.reverse']);
    for (const note of [noteA, noteB]) {
      const denied = await errorOf(asCompany(world.company, noDelete, () => services.actions.requestCancellation(world.company, noDelete, note.id, randomUUID(), cancelInput(true))));
      expect((denied as ForbiddenException).getResponse()).toEqual(deniedBody);
    }
    expect(await db.select().from(s.nfseDocumentEvents).where(inArray(s.nfseDocumentEvents.documentId, [noteA.id, noteB.id]))).toHaveLength(0);
  });

  it('ordem dos erros: chave desligada + cancelSale:true + membro sem permissões dá 409, não 403', async () => {
    const { world, services, document } = await authorizedSale({ cancelSale: false });
    const member = await seedMember(db, { accountId: world.actor.accountId, companyId: world.company }, 'COLLABORATOR', ['sales.access', 'sales.nfse_cancel']);
    const error = await errorOf(asCompany(world.company, member, () => services.actions.requestCancellation(world.company, member, document.id, randomUUID(), cancelInput(true))));
    expect(error).toBeInstanceOf(ConflictException);
    expect((error as ConflictException).getResponse()).toMatchObject({ code: 'SALE_CANCEL_SETTING_CHANGED' });
    expect(await db.select().from(s.nfseDocumentEvents).where(eq(s.nfseDocumentEvents.documentId, document.id))).toHaveLength(0);
  });

  it('D15: retirar sales.delete de quem pediu depois do pedido não impede o efeito', async () => {
    const { world, sale, services, document } = await authorizedSale({ cancelSale: true });
    const member = await seedMember(db, { accountId: world.actor.accountId, companyId: world.company }, 'COLLABORATOR', ['sales.access', 'sales.nfse_cancel', 'sales.delete', 'finance.access', 'finance.reverse']);
    const event = await cancelNote(services, world, document.id, true, member);
    await db.update(s.accountMembers).set({ permissions: ['sales.access', 'sales.nfse_cancel', 'finance.access', 'finance.reverse'] })
      .where(and(eq(s.accountMembers.accountId, world.actor.accountId), eq(s.accountMembers.userId, member)));
    await asCompany(world.company, null, () => saleCancellationService(db).apply(world.company, event.id));
    expect(await eventRow(event.id)).toMatchObject({ saleEffect: 'SALE_CANCELED' });
    expect(await saleRow(sale.id)).toMatchObject({ status: 'CANCELED' });
    const [history] = await db.select().from(s.saleStatusHistory).where(and(eq(s.saleStatusHistory.saleId, sale.id), eq(s.saleStatusHistory.toStatus, 'CANCELED')));
    expect(history.actorUserId).toBe(member);
  });

  it('T19: com a chave desligada, o mesmo membro cancela só a nota', async () => {
    const { world, services, document } = await authorizedSale({ cancelSale: false });
    const member = await seedMember(db, { accountId: world.actor.accountId, companyId: world.company }, 'COLLABORATOR', ['sales.access', 'sales.nfse_cancel']);
    const event = await asCompany(world.company, member, () => services.actions.requestCancellation(world.company, member, document.id, randomUUID(), cancelInput(false)));
    expect(event.cancelSale).toBe(false);
  });
});

describe('efeito pendente (D12, T16)', () => {
  it('REGISTERED com cancel_sale e sem marcador conta como em andamento, exceto para o próprio job', async () => {
    const { world, sale, services, document } = await authorizedSale({ cancelSale: true });
    const event = await cancelNote(services, world, document.id, true);
    expect((await saleFiscalState(db, world.company, sale.id)).inProgress).toBe(true);
    expect((await saleFiscalState(db, world.company, sale.id, { ignoreSaleEffectOf: event.id })).inProgress).toBe(false);
    const blocked = await errorOf(asCompany(world.company, world.owner, () => salesService(db).cancel(world.company, sale.id, world.owner, sale.version, 'Teste manual')));
    expect(blocked).toBeInstanceOf(ConflictException);
    await db.update(s.nfseDocumentEvents).set({ saleEffect: 'KEPT_NOT_CONFIRMED', saleEffectAt: new Date() }).where(eq(s.nfseDocumentEvents.id, event.id));
    expect((await saleFiscalState(db, world.company, sale.id)).inProgress).toBe(false);
  });

  it('cancelamento com a chave desligada não deixa nada pendente', async () => {
    const { world, sale, services, document } = await authorizedSale({ cancelSale: false });
    await cancelNote(services, world, document.id, false);
    expect((await saleFiscalState(db, world.company, sale.id)).inProgress).toBe(false);
  });
});

const saleCancelJobs = (eventId: string) => db.select().from(s.integrationOutbox).where(and(eq(s.integrationOutbox.topic, 'nfse.sale_cancel'), eq(s.integrationOutbox.aggregateId, eventId)));

describe('outbox do efeito na venda (D10, T10)', () => {
  it('só nasce quando o cancelamento é registrado, uma única vez, mesmo com reprocessamento', async () => {
    const { world, services, document } = await authorizedSale({ cancelSale: true });
    const event = await services.actions.requestCancellation(world.company, world.owner, document.id, randomUUID(), cancelInput(true));
    expect(await saleCancelJobs(event.id)).toHaveLength(0);
    expect(await inJob(world.company, () => services.events.process(world.company, event.id))).toBe('DONE');
    expect(await inJob(world.company, () => services.events.process(world.company, event.id))).toBe('DONE');
    expect(await saleCancelJobs(event.id)).toEqual([expect.objectContaining({ state: 'PENDING', payload: { companyId: world.company, eventId: event.id } })]);
  });

  it('com o retrato desligado não há job', async () => {
    const { world, services, document } = await authorizedSale({ cancelSale: false });
    const event = await cancelNote(services, world, document.id, false);
    expect(await saleCancelJobs(event.id)).toHaveLength(0);
  });
});

const today = () => new Intl.DateTimeFormat('sv-SE', { timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
const receivablesOf = async (saleId: string) => (await db.select({ id: s.receivables.id }).from(s.receivables).where(eq(s.receivables.saleId, saleId))).map(r => r.id);
const reversals = (receivableIds: string[]) => db.select().from(s.receivableMovements).where(and(inArray(s.receivableMovements.receivableId, receivableIds), eq(s.receivableMovements.kind, 'REVERSAL')));
const netReceived = async (saleId: string) => {
  const [row] = await db.execute<{ net: string }>(sql`select coalesce(sum(case when m.kind = 'RECEIPT' then m.amount else -m.amount end), 0)::text as net
    from receivable_movements m join receivables r on r.id = m.receivable_id where r.sale_id = ${saleId}`);
  return Number(row.net);
};
const eventRow = async (id: string) => (await db.select().from(s.nfseDocumentEvents).where(eq(s.nfseDocumentEvents.id, id)))[0];
const saleRow = async (id: string) => (await db.select().from(s.sales).where(eq(s.sales.id, id)))[0];
const effectLogs = (saleId: string) => db.select({ action: s.nfseEvents.action, message: s.nfseEvents.message }).from(s.nfseEvents)
  .innerJoin(s.nfseEmissionRequests, eq(s.nfseEmissionRequests.id, s.nfseEvents.emissionId))
  .where(and(eq(s.nfseEmissionRequests.saleId, saleId), inArray(s.nfseEvents.action, ['SALE_AUTO_CANCELED', 'SALE_AUTO_CANCEL_SKIPPED'])))
  .orderBy(s.nfseEvents.createdAt);

async function receive(world: World, saleId: string, installmentId: string, amount: string) {
  const key = randomUUID();
  await asCompany(world.company, world.owner, () => paymentsService(db).receipt(world.company, saleId, installmentId, world.owner, key, { amount, paymentMethod: 'PIX', receivedOn: COMPETENCE }));
  return (await db.select().from(s.receivableMovements).where(eq(s.receivableMovements.idempotencyKey, key)))[0];
}

/** Venda confirmada em duas parcelas, com a nota autorizada. */
async function twoInstallmentSale() {
  const world = await createWorld(db);
  await setCompanySetting(db, world.company, { cancelSaleOnNfseCancel: true });
  const sales = salesService(db);
  const draft = await sales.create(world.actor, randomUUID(), { customerId: world.customer.id, soldOn: COMPETENCE,
    items: [{ serviceId: world.service.id, quantity: '1.0000', unitPrice: '100.00', discountAmount: '0.00' }],
    installments: [{ paymentMethod: 'PIX', amount: '50.00', dueOn: '2027-12-05' }, { paymentMethod: 'PIX', amount: '50.00', dueOn: '2028-01-05' }] }, 'test:two-installments');
  await sales.confirm(world.actor, draft.id, { expectedVersion: draft.version, initialReceipts: [] }, 'test:two-installments');
  const sale = await asCompany(world.company, world.owner, () => sales.get(world.company, draft.id));
  const services = fiscalServices(db, world, sefinStub([]));
  const { document } = await emitAndAuthorize(services, world, sale.id);
  return { world, sale, services, document: document! };
}

describe('efeito na venda (T11 a T15, T17)', () => {
  it('T11/T17: estorna só os recebimentos sem estorno, cancela a venda e registra o efeito (homologação)', async () => {
    const { world, sale, services, document } = await twoInstallmentSale();
    const [first, second] = sale.installments;
    const r1 = await receive(world, sale.id, first.id, '20.00');
    const r2 = await receive(world, sale.id, second.id, '30.00');
    const r3 = await receive(world, sale.id, first.id, '10.00');
    await asCompany(world.company, world.owner, () => paymentsService(db).reverse(world.company, sale.id, r3.id, world.owner, randomUUID(), 'Estorno manual'));
    const event = await cancelNote(services, world, document.id, true);
    expect(await asCompany(world.company, null, () => saleCancellationService(db).apply(world.company, event.id))).toBe('DONE');

    const auto = (await reversals(await receivablesOf(sale.id))).filter(m => m.reference === `NFS-e ${document.number} cancelada`);
    expect(auto.map(m => [m.reversesMovementId, m.amount, m.effectiveOn, m.createdByUserId]).sort()).toEqual(
      [[r1.id, '20.00', today(), world.owner], [r2.id, '30.00', today(), world.owner]].sort());
    expect(await netReceived(sale.id)).toBe(0);
    expect(await saleRow(sale.id)).toMatchObject({ status: 'CANCELED', version: sale.version + 1 });
    const [history] = await db.select().from(s.saleStatusHistory).where(and(eq(s.saleStatusHistory.saleId, sale.id), eq(s.saleStatusHistory.toStatus, 'CANCELED')));
    expect(history).toMatchObject({ reason: `Cancelamento automático: NFS-e ${document.number} cancelada.`, actorUserId: world.owner });
    expect(await eventRow(event.id)).toMatchObject({ saleEffect: 'SALE_CANCELED', saleEffectAt: expect.any(Date) });
    expect(await effectLogs(sale.id)).toEqual([{ action: 'SALE_AUTO_CANCELED', message: `Venda #${sale.orderCode} cancelada automaticamente após o cancelamento da NFS-e ${document.number}. 2 recebimento(s) estornado(s).` }]);
  });

  it('T11: sem recebimentos, a mensagem diz que não havia o que estornar', async () => {
    const { world, sale, services, document } = await authorizedSale({ cancelSale: true });
    const event = await cancelNote(services, world, document.id, true);
    await asCompany(world.company, null, () => saleCancellationService(db).apply(world.company, event.id));
    expect((await effectLogs(sale.id))[0].message).toBe(`Venda #${sale.orderCode} cancelada automaticamente após o cancelamento da NFS-e ${document.number}. Nenhum recebimento a estornar.`);
  });

  it('T12: duas notas; a primeira mantém a venda sem estorno, a última cancela e estorna tudo', async () => {
    const world = await createWorld(db);
    await setCompanySetting(db, world.company, { cancelSaleOnNfseCancel: true });
    const sale = await createConfirmedSale(db, world, [{ serviceId: world.service.id, amount: '60.00' }, { serviceId: world.secondService.id, amount: '40.00' }]);
    const services = fiscalServices(db, world, sefinStub([]));
    allowLegacyMultipleServices(services.previews);
    const emission = await previewAndEmit(services, world, sale.id);
    const dpsRows = await db.select().from(s.nfseDps).where(eq(s.nfseDps.emissionId, emission.id));
    expect(dpsRows).toHaveLength(2);
    for (const dps of dpsRows) expect(await inJob(world.company, () => services.processor.process(world.company, dps.id))).toBe('DONE');
    const [noteA, noteB] = await db.select().from(s.nfseDocuments).where(inArray(s.nfseDocuments.dpsId, dpsRows.map(d => d.id)));
    const r1 = await receive(world, sale.id, sale.installments[0].id, '25.00');

    const first = await cancelNote(services, world, noteA.id, true);
    await asCompany(world.company, null, () => saleCancellationService(db).apply(world.company, first.id));
    expect(await eventRow(first.id)).toMatchObject({ saleEffect: 'KEPT_ACTIVE_NOTES' });
    expect(await saleRow(sale.id)).toMatchObject({ status: 'CONFIRMED' });
    expect(await reversals(await receivablesOf(sale.id))).toHaveLength(0);
    expect((await effectLogs(sale.id)).at(-1)?.message).toBe(`Venda #${sale.orderCode} mantida: ainda há NFS-e autorizada para ela.`);

    const last = await cancelNote(services, world, noteB.id, true);
    await asCompany(world.company, null, () => saleCancellationService(db).apply(world.company, last.id));
    expect(await eventRow(last.id)).toMatchObject({ saleEffect: 'SALE_CANCELED' });
    expect((await reversals(await receivablesOf(sale.id))).map(m => m.reversesMovementId)).toEqual([r1.id]);
  });

  it('T12: outro processo fiscal em andamento mantém a venda de forma definitiva', async () => {
    const { world, sale, services, document } = await authorizedSale({ cancelSale: true });
    const event = await cancelNote(services, world, document.id, true);
    await seedEmission(db, world, sale, { dpsStatus: 'READY', number: 90 });
    const cancellation = saleCancellationService(db);
    await asCompany(world.company, null, () => cancellation.apply(world.company, event.id));
    expect(await eventRow(event.id)).toMatchObject({ saleEffect: 'KEPT_IN_PROGRESS' });
    expect((await effectLogs(sale.id)).at(-1)?.message).toBe(`Venda #${sale.orderCode} mantida: há outra solicitação fiscal em andamento para ela.`);
    await db.update(s.nfseDps).set({ status: 'REJECTED' }).where(and(eq(s.nfseDps.sourceSaleId, sale.id), eq(s.nfseDps.status, 'READY')));
    await asCompany(world.company, null, () => cancellation.apply(world.company, event.id));
    expect(await saleRow(sale.id)).toMatchObject({ status: 'CONFIRMED' });
  });

  it('venda já cancelada ou não confirmada: efeito registrado sem mexer na venda', async () => {
    const canceled = await authorizedSale({ cancelSale: true });
    const e1 = await cancelNote(canceled.services, canceled.world, canceled.document.id, true);
    await db.update(s.sales).set({ status: 'CANCELED', canceledAt: new Date() }).where(eq(s.sales.id, canceled.sale.id));
    await asCompany(canceled.world.company, null, () => saleCancellationService(db).apply(canceled.world.company, e1.id));
    expect(await eventRow(e1.id)).toMatchObject({ saleEffect: 'SALE_ALREADY_CANCELED' });
    expect((await effectLogs(canceled.sale.id)).at(-1)?.message).toBe(`Venda #${canceled.sale.orderCode} já estava cancelada.`);
    const draft = await authorizedSale({ cancelSale: true });
    const e2 = await cancelNote(draft.services, draft.world, draft.document.id, true);
    await db.update(s.sales).set({ status: 'DRAFT' }).where(eq(s.sales.id, draft.sale.id));
    await asCompany(draft.world.company, null, () => saleCancellationService(db).apply(draft.world.company, e2.id));
    expect(await eventRow(e2.id)).toMatchObject({ saleEffect: 'KEPT_NOT_CONFIRMED' });
    expect((await effectLogs(draft.sale.id)).at(-1)?.message).toBe(`Venda #${draft.sale.orderCode} mantida: ela não está confirmada.`);
  });

  it('T13: duas execuções, em sequência e em paralelo, geram um único conjunto de estornos e um único histórico', async () => {
    const { world, sale, services, document } = await authorizedSale({ cancelSale: true });
    await receive(world, sale.id, sale.installments[0].id, '40.00');
    const event = await cancelNote(services, world, document.id, true);
    await Promise.all([asCompany(world.company, null, () => saleCancellationService(db).apply(world.company, event.id)), asCompany(world.company, null, () => saleCancellationService(db).apply(world.company, event.id))]);
    await asCompany(world.company, null, () => saleCancellationService(db).apply(world.company, event.id));
    expect(await reversals(await receivablesOf(sale.id))).toHaveLength(1);
    expect(await db.select().from(s.saleStatusHistory).where(and(eq(s.saleStatusHistory.saleId, sale.id), eq(s.saleStatusHistory.toStatus, 'CANCELED')))).toHaveLength(1);
    expect(await effectLogs(sale.id)).toHaveLength(1);
  });

  it('T14: recebimento em paralelo com o job nunca deixa recebido líquido numa venda cancelada', async () => {
    const { world, sale, services, document } = await authorizedSale({ cancelSale: true });
    const event = await cancelNote(services, world, document.id, true);
    await Promise.allSettled([
      asCompany(world.company, world.owner, () => paymentsService(db).receipt(world.company, sale.id, sale.installments[0].id, world.owner, randomUUID(), { amount: '30.00', paymentMethod: 'PIX', receivedOn: COMPETENCE })),
      asCompany(world.company, null, () => saleCancellationService(db).apply(world.company, event.id)),
    ]);
    expect(await saleRow(sale.id)).toMatchObject({ status: 'CANCELED' });
    expect(await netReceived(sale.id)).toBe(0);
  });

  it('T15: o job cancela pela mesma rotina do cancelamento manual, que decide a reversão do CRM', async () => {
    const { world, sale, services, document } = await authorizedSale({ cancelSale: true });
    const event = await cancelNote(services, world, document.id, true);
    const spy = vi.spyOn(SalesService.prototype, 'cancelInTx');
    await asCompany(world.company, null, () => saleCancellationService(db).apply(world.company, event.id));
    expect(spy).toHaveBeenCalledWith(expect.anything(), world.company, sale.id, world.owner, sale.version, `Cancelamento automático: NFS-e ${document.number} cancelada.`, { ignoreSaleEffectOf: event.id });
  });
});

describe('recusa e resultado incerto nunca mexem na venda (D8, T10)', () => {
  it.each(['REJECTED', 'UNKNOWN', 'PENDING'] as const)('evento %s não gera job nem efeito, e o serviço ignora o evento', async (status) => {
    const { world, sale, services, document } = await authorizedSale({ cancelSale: true });
    await receive(world, sale.id, sale.installments[0].id, '30.00');
    const event = await services.actions.requestCancellation(world.company, world.owner, document.id, randomUUID(), cancelInput(true));
    await db.update(s.nfseDocumentEvents).set({ status }).where(eq(s.nfseDocumentEvents.id, event.id));
    expect(await saleCancelJobs(event.id)).toHaveLength(0);
    expect(await asCompany(world.company, null, () => saleCancellationService(db).apply(world.company, event.id))).toBe('DONE');
    expect(await eventRow(event.id)).toMatchObject({ saleEffect: null, saleEffectAt: null });
    expect(await saleRow(sale.id)).toMatchObject({ status: 'CONFIRMED', version: sale.version });
    expect(await reversals(await receivablesOf(sale.id))).toHaveLength(0);
  });
});

describe('recusa e resultado incerto pelo processador real (D8, T10)', () => {
  async function requestedWith(call: NationalCall) {
    const { world, sale, document } = await authorizedSale({ cancelSale: true });
    await receive(world, sale.id, sale.installments[0].id, '30.00');
    const services = fiscalServices(db, world, call);
    const event = await services.actions.requestCancellation(world.company, world.owner, document.id, randomUUID(), cancelInput(true));
    return { world, sale, services, event };
  }
  const untouched = async (world: World, sale: { id: string; version: number }, eventId: string) => {
    expect(await saleCancelJobs(eventId)).toHaveLength(0);
    expect(await db.select().from(s.integrationOutbox).where(and(eq(s.integrationOutbox.topic, 'nfse.sale_cancel'), sql`${s.integrationOutbox.payload}->>'companyId' = ${world.company}`))).toHaveLength(0);
    expect(await eventRow(eventId)).toMatchObject({ saleEffect: null, saleEffectAt: null });
    expect(await saleRow(sale.id)).toMatchObject({ status: 'CONFIRMED', version: sale.version });
    expect(await reversals(await receivablesOf(sale.id))).toHaveLength(0);
  };

  it('SEFIN recusa o cancelamento: REJECTED, nenhum job e a venda intacta', async () => {
    const { world, sale, services, event } = await requestedWith(async () => ({ status: 400, body: { erros: [{ codigo: 'E0822', descricao: 'Prazo encerrado' }] } }));
    expect(await inJob(world.company, () => services.events.process(world.company, event.id))).toBe('DONE');
    expect((await eventRow(event.id)).status).toBe('REJECTED');
    await untouched(world, sale, event.id);
  });

  it('resultado incerto (timeout): UNKNOWN, nenhum job e a venda intacta', async () => {
    const { world, sale, services, event } = await requestedWith(async () => { throw new NationalTransportError('A comunicação fiscal excedeu o prazo. O resultado será consultado.', 'UNCERTAIN', false); });
    expect(await inJob(world.company, () => services.events.process(world.company, event.id))).toBe('UNKNOWN');
    expect((await eventRow(event.id)).status).toBe('UNKNOWN');
    await untouched(world, sale, event.id);
  });

  it('SEFIN responde sem resultado definitivo (500): UNKNOWN, nenhum job e a venda intacta', async () => {
    const { world, sale, services, event } = await requestedWith(async () => ({ status: 500, body: {} }));
    expect(await inJob(world.company, () => services.events.process(world.company, event.id))).toBe('UNKNOWN');
    expect((await eventRow(event.id)).status).toBe('UNKNOWN');
    await untouched(world, sale, event.id);
  });
});

describe('worker do efeito na venda (RF1.8, T18)', () => {
  let isolated: Awaited<ReturnType<typeof createIsolatedDatabase>>;
  beforeAll(async () => { isolated = await createIsolatedDatabase('nfse_sale_worker'); });
  afterAll(async () => { await isolated?.drop(); });

  it('erro vira nova tentativa sem FAILED; parado por 30 min gera SALE_EFFECT_STUCK; depois conclui', async () => {
    const wdb = isolated.db;
    const world = await createWorld(wdb);
    await setCompanySetting(wdb, world.company, { cancelSaleOnNfseCancel: true });
    const sale = await createConfirmedSale(wdb, world);
    const services = fiscalServices(wdb, world, sefinStub([]));
    const { document } = await emitAndAuthorize(services, world, sale.id);
    const event = await cancelNote(services, world, document!.id, true);
    await wdb.update(s.integrationOutbox).set({ state: 'COMPLETED', completedAt: new Date() }).where(inArray(s.integrationOutbox.topic, ['nfse.process', 'nfse.event', 'nfse.archive']));
    await wdb.update(s.integrationOutbox).set({ attempts: 8 }).where(eq(s.integrationOutbox.topic, 'nfse.sale_cancel'));
    const cancellation = saleCancellationService(wdb);
    const failing = vi.spyOn(cancellation, 'apply').mockRejectedValue(new Error('falha simulada'));
    const worker = nfseWorkerOf(wdb, services, cancellation);

    await worker.dispatchOne();
    const [job] = await wdb.select().from(s.integrationOutbox).where(eq(s.integrationOutbox.topic, 'nfse.sale_cancel'));
    expect(job).toMatchObject({ state: 'PENDING', attempts: 9, lastError: 'Efeito na venda pendente. Nova tentativa automática.' });
    expect(job.availableAt.getTime()).toBeGreaterThan(Date.now() + 14 * 60_000);

    const [registered] = await wdb.select().from(s.nfseDocumentEvents).where(eq(s.nfseDocumentEvents.id, event.id));
    const alerts = await worker.scanAlerts(new Date(registered.processedAt!.getTime() + 31 * 60_000));
    expect(alerts).toContainEqual({ event: 'nfse_operator_alert', condition: 'SALE_EFFECT_STUCK', resourceType: 'nfse_document_event', resourceId: event.id, companyId: world.company });

    failing.mockRestore();
    await wdb.update(s.integrationOutbox).set({ availableAt: new Date(0) }).where(eq(s.integrationOutbox.id, job.id));
    await worker.dispatchOne();
    expect((await wdb.select().from(s.integrationOutbox).where(eq(s.integrationOutbox.id, job.id)))[0].state).toBe('COMPLETED');
    expect((await wdb.select().from(s.nfseDocumentEvents).where(eq(s.nfseDocumentEvents.id, event.id)))[0].saleEffect).toBe('SALE_CANCELED');
  });
});
