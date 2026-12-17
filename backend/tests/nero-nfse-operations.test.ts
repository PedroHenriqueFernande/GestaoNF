// Operações fiscais do Nero (Spec Nero NFS-e 8.1 a 8.3, T2 a T5, T7, T11, T12).
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import * as s from '@gestaonf/database/schema';
import { operationKey } from '../src/assistant/actions/action.service.js';
import { translateError } from '../src/assistant/actions/error-translator.js';
import { money } from '../src/assistant/nero-format.js';
import { formatTaxId } from '../src/assistant/tools/write-support.js';
import { NFSE_MESSAGES } from '../src/fiscal/nfse-messages.js';
import { NFSE_CANCEL_SALE_PERMISSION_MESSAGE, type PermissionKey } from '@gestaonf/permissions';
import { NOT_ALLOWED_GUIDANCE } from '../src/permissions/actor.js';
import { NFSE_TEXT } from '../src/assistant/nfse-texts.js';
import { seedMember } from './helpers/crm-test-env.js';
import { nfseNero } from './helpers/nero-nfse-kit.js';
import { proposed, refused } from './helpers/nero-xml-kit.js';
import { addSeries, createConfirmedSale, createIsolatedDatabase, createWorld, CUSTOMER_TAX_ID, emitAndAuthorize, enableProduction, holdCompanyLock, preserveFiscalEnv, previewAndEmit, restoreProduction, saleRowIsFree, seedEmission, setCompanyEnvironment, setCompanySetting, setMeEpp,
  waitForLockWait, withoutProductionPackage, type World } from './nfse-fixtures.js';

// Emissão real contra o banco e a SEFIN simulada: sob a suíte inteira em paralelo passa dos 5 s padrão (mesma razão de nfse-production.test.ts).
vi.setConfig({ testTimeout: 30_000 });

let env: Awaited<ReturnType<typeof createIsolatedDatabase>>;
beforeAll(async () => { env = await createIsolatedDatabase('nero_nfse_ops'); });
afterAll(async () => { await env?.drop(); });
let restoreEnv: () => void;
beforeEach(() => { restoreEnv = preserveFiscalEnv(); });
afterEach(() => { restoreProduction(); restoreEnv(); });

const emit = (numero_pedido: unknown) => ({ tool: 'emitir_nfse', args: { numero_pedido } });
const DASH = new RegExp(`[${String.fromCharCode(0x2013)}${String.fromCharCode(0x2014)}]`);
const CHANGED = 'O resultado desta operação mudou desde o resumo. Peça uma nova proposta para conferir antes de confirmar.';
async function fiscalCounts(world: World) {
  const byCompany = <T extends { companyId: unknown }>(table: T) => env.db.select().from(table as never).where(eq((table as unknown as { companyId: typeof s.nfseDps.companyId }).companyId, world.company));
  return {
    previews: (await byCompany(s.nfsePreviews)).length, emissions: (await byCompany(s.nfseEmissionRequests)).length, dps: (await byCompany(s.nfseDps)).length,
    events: (await byCompany(s.nfseDocumentEvents)).length, followups: (await byCompany(s.neroNfseFollowups)).length,
    outbox: (await env.db.select().from(s.integrationOutbox).where(eq(s.integrationOutbox.topic, 'nfse.process'))).length,
    nextNumber: (await byCompany(s.nfseSeries) as Array<{ nextNumber: bigint }>)[0].nextNumber,
  };
}
async function setup() {
  const world = await createWorld(env.db);
  const sale = await createConfirmedSale(env.db, world);
  const nero = await nfseNero(env.db, world);
  return { world, sale, nero, ctx: await nero.context() };
}

describe('emitir_nfse: ensaio (T2)', () => {
  it('propõe com o resumo determinístico e não grava nada', async () => {
    const { world, sale, nero, ctx } = await setup();
    const before = await fiscalCounts(world);
    const p = proposed(await nero.actions.propose(ctx, [emit(sale.orderCode)]));
    expect(p.summary).toContain(`1. Emitir NFS-e do pedido ${sale.orderCode} para Cliente Teste (${formatTaxId(CUSTOMER_TAX_ID)}), ${money('100.00')}, competência 01/12/2026 (data da venda): Consultoria. Ambiente: homologação (teste, sem valor fiscal).`);
    expect(p.summary).not.toMatch(DASH);
    expect(await fiscalCounts(world)).toEqual(before);
  });

  it('ME/EPP sem alíquota: TOTAL_TAX_REQUIRED com a mensagem do site; com alíquota, passa', async () => {
    const { world, sale, nero, ctx } = await setup();
    await setMeEpp(env.db, world, null);
    expect(refused(await nero.actions.propose(ctx, [emit(sale.orderCode)]))).toMatchObject({ kind: 'VALIDATION', operation: 'emitir_nfse',
      message: expect.stringContaining('Informe a Alíquota do Simples Nacional (tributos aproximados) no cadastro da empresa, em Cadastros › Empresa.') });
    await setMeEpp(env.db, world, '6.0000');
    proposed(await nero.actions.propose(ctx, [emit(sale.orderCode)]));
  });

  it('nota real indisponível, empresa travada, competência 2027 e serviços já autorizados', async () => {
    const { world, sale, nero, ctx } = await setup();
    await addSeries(env.db, world, 'PRODUCTION');
    await setCompanyEnvironment(env.db, world, 'PRODUCTION');
    withoutProductionPackage();
    try {
      expect(refused(await nero.actions.propose(ctx, [emit(sale.orderCode)])).message).toContain(NFSE_MESSAGES.PRODUCTION_UNAVAILABLE);
    } finally { restoreProduction(); }
    await setCompanyEnvironment(env.db, world, 'HOMOLOGATION');
    const other = await createConfirmedSale(env.db, world);
    const pending = await seedEmission(env.db, world, other, { dpsStatus: 'RESERVED', number: 50 });
    expect(refused(await nero.actions.propose(ctx, [emit(sale.orderCode)])).message).toContain('Nota travada, aguarde.');
    await env.db.update(s.nfseDps).set({ status: 'REJECTED' }).where(eq(s.nfseDps.id, pending.dps.id));
    await env.db.update(s.saleItems).set({ performedOn: '2027-01-04' }).where(eq(s.saleItems.saleId, sale.id));
    // Flag do IBS/CBS desligada (D13): a competência de 2027 segue recusada pelo texto antigo.
    delete process.env.NFSE_IBSCBS_HOMOLOGATION_ENABLED;
    delete process.env.NFSE_IBSCBS_PRODUCTION_ENABLED;
    expect(refused(await nero.actions.propose(ctx, [emit(sale.orderCode)])).message).toContain(NFSE_MESSAGES.COMPETENCE_2027_UNSUPPORTED);
    const done = await createConfirmedSale(env.db, world);
    await seedEmission(env.db, world, done, { dpsStatus: 'AUTHORIZED', number: 51 });
    expect(refused(await nero.actions.propose(ctx, [emit(done.orderCode)])).message).toContain('já possuem NFS-e autorizada');
  });
});

describe('emitir_nfse: IBS/CBS a partir de 2027 (Spec IBS/CBS 12, D17)', () => {
  afterEach(() => { vi.useRealTimers(); });

  it('com a flag de homologação ligada, o serviço sem classificação é recusado com a mensagem da prévia', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2027-01-15T12:00:00Z'));
    process.env.NFSE_IBSCBS_HOMOLOGATION_ENABLED = 'true';
    const { sale, nero, ctx } = await setup();
    await env.db.update(s.saleItems).set({ performedOn: '2027-01-04' }).where(eq(s.saleItems.saleId, sale.id));
    const message = refused(await nero.actions.propose(ctx, [emit(sale.orderCode)])).message;
    expect(message).toContain('Informe o código indicador da operação e a classificação do IBS/CBS de Consultoria na aba Fiscal do serviço.');
    expect(message).not.toContain(NFSE_MESSAGES.COMPETENCE_2027_UNSUPPORTED);
  });
});

describe('emitir_nfse: confirmação (T3)', () => {
  it('cria a solicitação com a chave da operação e o acompanhamento no mesmo commit', async () => {
    const { world, sale, nero, ctx } = await setup();
    const p = proposed(await nero.actions.propose(ctx, [emit(sale.orderCode)]));
    expect(await nero.actions.confirm(p.actionId, ctx)).toMatchObject({ status: 'EXECUTED', labels: [`Emissão da NFS-e do pedido ${sale.orderCode} enviada à SEFIN`] });
    const [emission] = await env.db.select().from(s.nfseEmissionRequests).where(eq(s.nfseEmissionRequests.saleId, sale.id));
    expect(emission).toMatchObject({ requestKey: operationKey(p.actionId, 0), createdByUserId: world.owner, kind: 'ISSUE' });
    const followups = await env.db.select().from(s.neroNfseFollowups).where(eq(s.neroNfseFollowups.emissionRequestId, emission.id));
    expect(followups).toMatchObject([{ kind: 'ISSUE', status: 'PENDING', assistantActionId: p.actionId, originInboxEventId: nero.channel.inboxEventId, conversationId: nero.channel.conversationId }]);
  });

  it('sem replyTo (canal Meta) não cria acompanhamento', async () => {
    const { sale, nero } = await setup();
    const ctx = await nero.context(undefined, { replyTo: false });
    const p = proposed(await nero.actions.propose(ctx, [emit(sale.orderCode)]));
    await nero.actions.confirm(p.actionId, ctx);
    expect(await env.db.select().from(s.neroNfseFollowups).where(eq(s.neroNfseFollowups.assistantActionId, p.actionId))).toHaveLength(0);
  });

  it('duas confirmações simultâneas geram uma emissão e um acompanhamento', async () => {
    const { world, sale, nero, ctx } = await setup();
    const p = proposed(await nero.actions.propose(ctx, [emit(sale.orderCode)]));
    const outcomes = await Promise.all([nero.actions.confirm(p.actionId, ctx), nero.actions.confirm(p.actionId, ctx)]);
    expect(outcomes.map((outcome) => outcome.status).sort()).toEqual(['ALREADY_EXECUTED', 'EXECUTED']);
    expect((await fiscalCounts(world)).emissions).toBe(1);
    expect((await fiscalCounts(world)).followups).toBe(1);
  });

  it('RETRYABLE desfaz tudo; a nova confirmação usa as mesmas chaves e não duplica', async () => {
    const { world, sale, nero, ctx } = await setup();
    let failures = 0; // o ensaio da proposta também executa a operação: só falha depois dela
    nero.registry.registerWrite({ kind: 'WRITE', name: 'falha_uma_vez', permission: 'sales.access', description: 'teste', schema: z.object({}).strict(),
      summarize: () => 'Falha simulada', execute: async () => { if (failures-- > 0) throw new Error('falha simulada'); return { entityId: null, label: 'ok', summary: 'Passo de teste' }; } });
    const p = proposed(await nero.actions.propose(ctx, [emit(sale.orderCode), { tool: 'falha_uma_vez', args: {} }]));
    failures = 1;
    expect(await nero.actions.confirm(p.actionId, ctx)).toMatchObject({ status: 'RETRYABLE' });
    expect(await fiscalCounts(world)).toMatchObject({ emissions: 0, followups: 0, previews: 0 });
    expect(await nero.actions.confirm(p.actionId, ctx)).toMatchObject({ status: 'EXECUTED' });
    const emissions = await env.db.select().from(s.nfseEmissionRequests).where(and(eq(s.nfseEmissionRequests.companyId, world.company), eq(s.nfseEmissionRequests.saleId, sale.id)));
    expect(emissions).toMatchObject([{ requestKey: operationKey(p.actionId, 0) }]);
    expect((await fiscalCounts(world)).followups).toBe(1);
  });
});

const correct = (numero_pedido: string, justificativa = 'Descrição do serviço saiu errada na nota', motivo = 'OUTROS') =>
  ({ tool: 'corrigir_nfse', args: { numero_pedido, motivo, justificativa } });

describe('corrigir_nfse (F4, RN7 a RN9)', () => {
  it('lote corrigir + alterar_venda + emitir: resumo, uma confirmação, substituta e acompanhamento', async () => {
    const { world, sale, nero, ctx } = await setup();
    const { document } = await emitAndAuthorize(nero.fiscal, world, sale.id);
    const p = proposed(await nero.actions.propose(ctx, [correct(sale.orderCode), { tool: 'alterar_venda', args: { numero_pedido: sale.orderCode, observacoes: 'Revisão anual do contrato' } }, emit(sale.orderCode)]));
    expect(p.summary).toContain(`1. Abrir a correção da NFS-e ${document.number} do pedido ${sale.orderCode}. Motivo: Correção de dados da nota (outros). Justificativa: "Descrição do serviço saiu errada na nota"`);
    expect(p.summary).toContain(`3. Emitir a NFS-e substituta da nota ${document.number} do pedido ${sale.orderCode} para Cliente Teste`);
    expect(await nero.actions.confirm(p.actionId, ctx)).toMatchObject({ status: 'EXECUTED', labels: [`Correção da NFS-e ${document.number} aberta`, expect.any(String), `Emissão da NFS-e do pedido ${sale.orderCode} enviada à SEFIN`] });
    const [substitute] = await env.db.select().from(s.nfseEmissionRequests).where(and(eq(s.nfseEmissionRequests.saleId, sale.id), eq(s.nfseEmissionRequests.kind, 'SUBSTITUTION')));
    expect(substitute.substitutesDocumentId).toBe(document.id);
    const [row] = await env.db.select().from(s.nfseDocuments).where(eq(s.nfseDocuments.id, document.id));
    expect(row).toMatchObject({ substitutionReasonCode: '99', substitutionReasonText: 'Descrição do serviço saiu errada na nota' });
    expect(await env.db.select().from(s.neroNfseFollowups).where(eq(s.neroNfseFollowups.emissionRequestId, substitute.id))).toMatchObject([{ kind: 'SUBSTITUTION' }]);
  });

  it('trava do MEI aparece no ensaio, na emissão, e nada é gravado', async () => {
    const { world, sale, nero, ctx } = await setup();
    const { document } = await emitAndAuthorize(nero.fiscal, world, sale.id);
    const cause = refused(await nero.actions.propose(ctx, [correct(sale.orderCode), { tool: 'alterar_venda', args: { numero_pedido: sale.orderCode, data: '2026-11-20' } }, emit(sale.orderCode)]));
    expect(cause).toMatchObject({ kind: 'VALIDATION', operation: 'emitir_nfse', message: expect.stringContaining('A competência da nota substituta não pode mudar') });
    expect((await env.db.select().from(s.nfseDocuments).where(eq(s.nfseDocuments.id, document.id)))[0].substitutionReasonCode).toBeNull();
  });

  it('M12 sem nota vigente; justificativa normalizada e com limites; motivos mapeados', async () => {
    const { world, sale, nero, ctx } = await setup();
    expect(refused(await nero.actions.propose(ctx, [correct(sale.orderCode), emit(sale.orderCode)])).message).toBe(`O pedido ${sale.orderCode} não tem NFS-e autorizada para corrigir.`);
    await emitAndAuthorize(nero.fiscal, world, sale.id);
    expect(refused(await nero.actions.propose(ctx, [correct(sale.orderCode, 'curta'), emit(sale.orderCode)]))).toMatchObject({ kind: 'VALIDATION', fields: [expect.objectContaining({ path: 'justificativa' })] });
    expect(refused(await nero.actions.propose(ctx, [correct(sale.orderCode, 'x'.repeat(256)), emit(sale.orderCode)]))).toMatchObject({ kind: 'VALIDATION' });
    const p = proposed(await nero.actions.propose(ctx, [correct(sale.orderCode, 'Tomador rejeitou\n a nota emitida', 'REJEICAO_TOMADOR'), emit(sale.orderCode)]));
    expect(p.summary).toContain('Motivo: Rejeição pelo tomador ou intermediário. Justificativa: "Tomador rejeitou a nota emitida"');
  });
});

const cancel = (numero_pedido: string, numero_nota: string | null = null, motivo = 'SERVICO_NAO_PRESTADO', justificativa = 'O serviço não foi prestado ao cliente') =>
  ({ tool: 'cancelar_nfse', args: { numero_pedido, numero_nota, motivo, justificativa } });
const eventsOf = (documentId: string) => env.db.select().from(s.nfseDocumentEvents).where(eq(s.nfseDocumentEvents.documentId, documentId));

describe('cancelar_nfse (T7)', () => {
  it('resumo, motivo mapeado, justificativa normalizada, acompanhamento e idempotência', async () => {
    const { world, sale, nero, ctx } = await setup();
    const { document } = await emitAndAuthorize(nero.fiscal, world, sale.id);
    const p = proposed(await nero.actions.propose(ctx, [cancel(sale.orderCode, null, 'SERVICO_NAO_PRESTADO', 'O serviço não foi\n prestado ao cliente')]));
    expect(p.summary).toContain(`1. Cancelar a NFS-e ${document.number} do pedido ${sale.orderCode} (Cliente Teste, ${money('100.00')}). Motivo: Serviço não prestado. Justificativa: "O serviço não foi prestado ao cliente". Ambiente: homologação (teste, sem valor fiscal).`);
    expect(p.summary).not.toContain('Cancelar nota cancela venda');
    expect(await eventsOf(document.id)).toHaveLength(0);
    expect(await nero.actions.confirm(p.actionId, ctx)).toMatchObject({ status: 'EXECUTED', labels: [`Cancelamento da NFS-e ${document.number} enviado à SEFIN`] });
    expect(await nero.actions.confirm(p.actionId, ctx)).toMatchObject({ status: 'ALREADY_EXECUTED' });
    const events = await eventsOf(document.id);
    expect(events).toMatchObject([{ reasonCode: '2', reasonText: 'O serviço não foi prestado ao cliente', cancelSale: false, requestKey: operationKey(p.actionId, 0), createdByUserId: world.owner }]);
    expect(await env.db.select().from(s.neroNfseFollowups).where(eq(s.neroNfseFollowups.documentEventId, events[0].id))).toMatchObject([{ kind: 'CANCELLATION', status: 'PENDING' }]);
  });

  it('M10 com duas notas, M11 com nota de outro pedido, M12 sem nota; ERRO_EMISSAO e OUTROS', async () => {
    const world = await createWorld(env.db);
    const nero = await nfseNero(env.db, world);
    const ctx = await nero.context();
    const two = await createConfirmedSale(env.db, world, [{ serviceId: world.service.id, amount: '60.00' }, { serviceId: world.secondService.id, amount: '40.00' }]);
    await seedEmission(env.db, world, two, { dpsStatus: 'AUTHORIZED', number: 1, itemIds: [two.items[0].id] });
    await seedEmission(env.db, world, two, { dpsStatus: 'AUTHORIZED', number: 2, itemIds: [two.items[1].id] });
    expect(refused(await nero.actions.propose(ctx, [cancel(two.orderCode)])).message).toBe(`O pedido ${two.orderCode} tem mais de uma nota. Diga o número da nota que quer cancelar.`);
    expect(refused(await nero.actions.propose(ctx, [cancel(two.orderCode, '999')])).message).toBe(`A NFS-e 999 não é do pedido ${two.orderCode}.`);
    expect(proposed(await nero.actions.propose(ctx, [cancel(two.orderCode, '2', 'ERRO_EMISSAO')])).summary).toContain('Cancelar a NFS-e 2 do pedido');
    const none = await createConfirmedSale(env.db, world);
    expect(refused(await nero.actions.propose(ctx, [cancel(none.orderCode)])).message).toBe(`O pedido ${none.orderCode} não tem NFS-e autorizada para cancelar.`);
    expect(refused(await nero.actions.propose(ctx, [cancel(two.orderCode, '1', 'MOTIVO_NOVO')]))).toMatchObject({ kind: 'VALIDATION' });
    expect(proposed(await nero.actions.propose(ctx, [cancel(two.orderCode, '1', 'OUTROS')])).summary).toContain('Motivo: Outros.');
  });

  it('RN13: com a chave ligada o resumo avisa, o pedido leva o retrato e a troca da chave antes de confirmar dá conflito', async () => {
    const { world, sale, nero, ctx } = await setup();
    const { document } = await emitAndAuthorize(nero.fiscal, world, sale.id);
    await setCompanySetting(env.db, world.company, { cancelSaleOnNfseCancel: true });
    const p = proposed(await nero.actions.propose(ctx, [cancel(sale.orderCode)]));
    expect(p.summary).toContain('Com a opção "Cancelar nota cancela venda" ligada, quando a SEFIN confirmar o cancelamento, a venda será cancelada e os recebimentos dela serão estornados.');
    await setCompanySetting(env.db, world.company, { cancelSaleOnNfseCancel: false });
    expect(await nero.actions.confirm(p.actionId, ctx)).toMatchObject({ status: 'FAILED', cause: { message: CHANGED } });
    await setCompanySetting(env.db, world.company, { cancelSaleOnNfseCancel: true });
    const again = proposed(await nero.actions.propose(ctx, [cancel(sale.orderCode)]));
    expect(await nero.actions.confirm(again.actionId, ctx)).toMatchObject({ status: 'EXECUTED' });
    expect(await eventsOf(document.id)).toMatchObject([{ cancelSale: true }]);
  });

  it('permissões: sem Cancelar NFS-e não há ferramenta; com a chave ligada, sem excluir vendas, a recusa é a do site', async () => {
    const { world, sale, nero } = await setup();
    await emitAndAuthorize(nero.fiscal, world, sale.id);
    const reader = await seedMember(env.db, { accountId: world.actor.accountId, companyId: world.company }, 'COLLABORATOR', ['sales.access']);
    const readerCtx = await nero.context(reader);
    expect(nero.registry.writeOperations(readerCtx).map((operation) => operation.name)).not.toContain('cancelar_nfse');
    expect(refused(await nero.actions.propose(readerCtx, [cancel(sale.orderCode)]))).toMatchObject({ kind: 'FORBIDDEN', message: NOT_ALLOWED_GUIDANCE });
    const canceller = await seedMember(env.db, { accountId: world.actor.accountId, companyId: world.company }, 'COLLABORATOR', ['sales.access', 'sales.nfse_cancel']);
    await setCompanySetting(env.db, world.company, { cancelSaleOnNfseCancel: true });
    expect(refused(await nero.actions.propose(await nero.context(canceller), [cancel(sale.orderCode)]))).toMatchObject({ kind: 'FORBIDDEN', message: NFSE_CANCEL_SALE_PERMISSION_MESSAGE });
  });
});

describe('lote fiscal no ActionService (RN15 a RN20)', () => {
  it('M13a a M13c antes do ensaio: nada é ensaiado nem gravado', async () => {
    const { world, sale, nero, ctx } = await setup();
    const other = await createConfirmedSale(env.db, world);
    expect(refused(await nero.actions.propose(ctx, [emit(sale.orderCode), emit(other.orderCode)]))).toMatchObject({ kind: 'VALIDATION', message: NFSE_TEXT.oneEmission });
    expect(refused(await nero.actions.propose(ctx, [correct(sale.orderCode)])).message).toBe(NFSE_TEXT.correctionNeedsEmission);
    expect(refused(await nero.actions.propose(ctx, [cancel(sale.orderCode), emit(other.orderCode)])).message).toBe(NFSE_TEXT.cancelAlone);
    expect(await fiscalCounts(world)).toMatchObject({ emissions: 0, previews: 0 });
  });

  it('M13d depois do ensaio: produção e homologação no mesmo lote', async () => {
    const { world, sale, nero, ctx } = await setup();
    const { document } = await emitAndAuthorize(nero.fiscal, world, sale.id);
    const second = await createConfirmedSale(env.db, world);
    const { document: other } = await emitAndAuthorize(nero.fiscal, world, second.id);
    await env.db.update(s.nfseDocuments).set({ environment: 'PRODUCTION' }).where(eq(s.nfseDocuments.id, other.id));
    expect(refused(await nero.actions.propose(ctx, [cancel(sale.orderCode), cancel(second.orderCode)])).message).toBe(NFSE_TEXT.oneEnvironment);
    expect(await eventsOf(document.id)).toHaveLength(0);
  });

  it('D23: lote com operação fiscal trava a empresa antes da primeira operação, no ensaio e na confirmação', async () => {
    const { world, sale, nero, ctx } = await setup();
    const batch = [{ tool: 'alterar_venda', args: { numero_pedido: sale.orderCode, observacoes: 'Ordem de locks' } }, emit(sale.orderCode)];
    let site = await holdCompanyLock(env.db, world.company);
    const proposal = nero.actions.propose(ctx, batch);
    await waitForLockWait(env.db);
    expect(await saleRowIsFree(env.db, sale.id)).toBe(true);
    await site.release();
    const p = proposed(await proposal);
    site = await holdCompanyLock(env.db, world.company);
    const confirmation = nero.actions.confirm(p.actionId, ctx);
    await waitForLockWait(env.db);
    expect(await saleRowIsFree(env.db, sale.id)).toBe(true);
    await site.release();
    expect(await confirmation).toMatchObject({ status: 'EXECUTED' });
  });

  it('pergunta da proposta segue a operação fiscal e o ambiente e abre o resumo (RN20)', async () => {
    const { sale, nero, ctx } = await setup();
    const first = (summary: string) => summary.split('\n')[0];
    expect(first(proposed(await nero.actions.propose(ctx, [emit(sale.orderCode)])).summary)).toBe('Emitir nota de homologação na *Empresa Teste*?');
    const plain = proposed(await nero.actions.propose(ctx, [{ tool: 'alterar_venda', args: { numero_pedido: sale.orderCode, observacoes: 'Sem nota' } }]));
    expect(first(plain.summary)).toBe('Posso gravar na *Empresa Teste*?');
  });

  it('confirmação recusa um lote gravado que viole RN15 a RN17 (defesa em profundidade)', async () => {
    const { world, sale, nero, ctx } = await setup();
    const other = await createConfirmedSale(env.db, world);
    const p = proposed(await nero.actions.propose(ctx, [emit(sale.orderCode)]));
    const [row] = await env.db.select().from(s.assistantActions).where(eq(s.assistantActions.id, p.actionId));
    // A confirmação executa a coluna `operations`; é ela que se adultera.
    await env.db.update(s.assistantActions).set({ operations: [...(row.operations ?? []), emit(other.orderCode)] }).where(eq(s.assistantActions.id, p.actionId));
    expect(await nero.actions.confirm(p.actionId, ctx)).toMatchObject({ status: 'FAILED', cause: { message: NFSE_TEXT.oneEmission } });
    expect((await fiscalCounts(world)).emissions).toBe(0);
  });
});

describe('catálogo por permissão (T12, RN31, RN32)', () => {
  const FISCAL = ['emitir_nfse', 'corrigir_nfse', 'cancelar_nfse', 'enviar_nota'];

  it('cada ferramenta aparece só para quem tem a permissão do site', async () => {
    const world = await createWorld(env.db);
    const nero = await nfseNero(env.db, world);
    const scope = { accountId: world.actor.accountId, companyId: world.company };
    const names = async (permissions: PermissionKey[]) => {
      const ctx = await nero.context(await seedMember(env.db, scope, 'COLLABORATOR', permissions));
      return [...nero.registry.writeOperations(ctx), ...nero.registry.readTools(ctx)].map((tool) => tool.name).filter((name) => FISCAL.includes(name)).sort();
    };
    expect(await names(['sales.access'])).toEqual(['enviar_nota']);
    expect(await names(['sales.access', 'sales.nfse_issue'])).toEqual(['emitir_nfse', 'enviar_nota']);
    expect(await names(['sales.access', 'sales.edit', 'sales.nfse_edit'])).toEqual(['corrigir_nfse', 'emitir_nfse', 'enviar_nota']);
    expect(await names(['sales.access', 'sales.nfse_cancel'])).toEqual(['cancelar_nfse', 'enviar_nota']);
  });

  it('sem a permissão, a proposta vem com a orientação genérica, sem o nome da permissão', async () => {
    const { world, sale, nero } = await setup();
    const reader = await seedMember(env.db, { accountId: world.actor.accountId, companyId: world.company }, 'COLLABORATOR', ['sales.access']);
    const cause = refused(await nero.actions.propose(await nero.context(reader), [emit(sale.orderCode)]));
    expect(cause).toMatchObject({ kind: 'FORBIDDEN', message: NOT_ALLOWED_GUIDANCE });
    expect(cause.message).not.toContain('nfse');
  });
});

describe('mudou entre a proposta e a confirmação (T4, D14)', () => {
  it('CPF do tomador trocado: CHANGED e nada emitido', async () => {
    const { world, sale, nero, ctx } = await setup();
    const p = proposed(await nero.actions.propose(ctx, [emit(sale.orderCode)]));
    await env.db.update(s.customers).set({ taxId: '11144477735' }).where(eq(s.customers.id, world.customer.id));
    expect(await nero.actions.confirm(p.actionId, ctx)).toMatchObject({ status: 'FAILED', cause: { message: CHANGED } });
    expect(await fiscalCounts(world)).toMatchObject({ emissions: 0, followups: 0 });
  });

  it('empresa passou para produção: CHANGED; a nova proposta avisa "nota real"', async () => {
    enableProduction();
    const { world, sale, nero, ctx } = await setup();
    const p = proposed(await nero.actions.propose(ctx, [emit(sale.orderCode)]));
    await addSeries(env.db, world, 'PRODUCTION');
    await setCompanyEnvironment(env.db, world, 'PRODUCTION');
    expect(await nero.actions.confirm(p.actionId, ctx)).toMatchObject({ status: 'FAILED', cause: { message: CHANGED } });
    expect((await fiscalCounts(world)).emissions).toBe(0);
    const again = proposed(await nero.actions.propose(ctx, [emit(sale.orderCode)]));
    expect(again.summary).toContain('Ambiente: produção (nota real, com valor fiscal).');
    expect(again.summary.split('\n')[0]).toBe('Emitir nota na *Empresa Teste*?');
  });
});

describe('venda e nota na mesma confirmação (F2, RN1)', () => {
  it('criar_venda + emitir_nfse com $ref: resumo "da venda acima", uma confirmação, nota da venda criada', async () => {
    const { world, nero, ctx } = await setup();
    const p = proposed(await nero.actions.propose(ctx, [
      { tool: 'criar_venda', args: { cliente_id: world.customer.id, data: '2026-12-01', os: null, observacoes: null,
        itens: [{ servico_id: world.service.id, quantidade: '1', valor_unitario: '100.00', desconto: null, descricao: null }],
        parcelas: [{ forma: 'PIX', valor: '100.00', vencimento: '2027-12-05' }] } },
      { tool: 'emitir_nfse', args: { numero_pedido: { $ref: 0 } } },
    ]));
    expect(p.summary).toContain('2. Emitir NFS-e da venda acima para Cliente Teste');
    expect(await nero.actions.confirm(p.actionId, ctx)).toMatchObject({ status: 'EXECUTED', followups: true });
    const emissions = await env.db.select().from(s.nfseEmissionRequests).where(eq(s.nfseEmissionRequests.companyId, world.company));
    expect(emissions).toHaveLength(1);
    const [sale] = await env.db.select().from(s.sales).where(eq(s.sales.id, emissions[0].saleId));
    expect(sale.status).toBe('CONFIRMED');
  });
});

describe('concorrência com o site (T11, D23)', () => {
  it('emissão do site contra o lote [alterar_venda, emitir_nfse]: no máximo uma emissão, nenhum estado parcial e nenhum 40P01', async () => {
    const { world, sale, nero, ctx } = await setup();
    const p = proposed(await nero.actions.propose(ctx, [{ tool: 'alterar_venda', args: { numero_pedido: sale.orderCode, observacoes: 'Ajuste do Nero' } }, emit(sale.orderCode)]));
    const [site, neroResult] = await Promise.allSettled([previewAndEmit(nero.fiscal, world, sale.id), nero.actions.confirm(p.actionId, ctx)]);
    expect((await fiscalCounts(world)).emissions).toBeLessThanOrEqual(1);
    const [after] = await env.db.select().from(s.sales).where(eq(s.sales.id, sale.id));
    const neroDone = neroResult.status === 'fulfilled' && neroResult.value.status === 'EXECUTED';
    expect(after.notes === 'Ajuste do Nero').toBe(neroDone);
    if (neroDone) expect(site.status).toBe('rejected');
    // D23: com a ordem única, ninguém cai em deadlock; o Nero nunca vira RETRYABLE e o site nunca recebe 40P01.
    expect(neroResult.status === 'fulfilled' && neroResult.value.status).not.toBe('RETRYABLE');
    if (site.status === 'rejected') {
      const error = site.reason as { code?: string; cause?: { code?: string } };
      expect(error.code ?? error.cause?.code).not.toBe('40P01');
    }
  });

  it('deadlock do Postgres vira RETRYABLE (UNEXPECTED), nunca FAILED', () => {
    expect(translateError({ code: '40P01' }, 1, 'emitir_nfse')).toMatchObject({ kind: 'UNEXPECTED' });
    expect(translateError({ cause: { code: '40P01' } }, 1, 'emitir_nfse')).toMatchObject({ kind: 'UNEXPECTED' });
  });
});
