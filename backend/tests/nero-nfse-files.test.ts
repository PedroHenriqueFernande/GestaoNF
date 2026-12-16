// enviar_nota (Spec Nero NFS-e 8.4, RN29 a RN31, D20, D21): situação e arquivos sob pedido, sem confirmação.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { unzipSync } from 'fflate';
import * as s from '@gestaonf/database/schema';
import { documentSlotsExceeded } from '../src/assistant/agent-orchestrator.service.js';
import { createNfseFileTool } from '../src/assistant/tools/nfse-tools.js';
import { createConfirmedSale, createIsolatedDatabase, createWorld, emitAndAuthorize, inJob, previewAndEmit, allowLegacyMultipleServices, salesService, seedCancellationEvent, seedEmission, type TestDb } from './nfse-fixtures.js';
import { RecordingDelivery } from './helpers/nero-xml-kit.js';
import { nfseNero } from './helpers/nero-nfse-kit.js';
import { createSaleDetailTool } from '../src/assistant/tools/sales-tools.js';

// Emissão real contra o banco e a SEFIN simulada: sob a suíte inteira em paralelo passa dos 5 s padrão (mesma razão de nfse-production.test.ts).
vi.setConfig({ testTimeout: 30_000 });

// O texto do PDF sai comprimido: a marca da nota cancelada é conferida pela entrada do gerador, não pelos bytes.
const pdfInputs = vi.hoisted(() => [] as { status: string }[][]);
vi.mock('../src/fiscal/nfse-pdf.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../src/fiscal/nfse-pdf.js')>();
  return { ...original, nfseDocumentPdf: (documents: { status: string }[]) => { pdfInputs.push(documents.map((document) => ({ status: document.status }))); return original.nfseDocumentPdf(documents as never); } };
});

let database: Awaited<ReturnType<typeof createIsolatedDatabase>>;
let db: TestDb;
beforeAll(async () => { database = await createIsolatedDatabase('nero_nfse_files'); db = database.db; });
afterAll(async () => { await database?.drop(); });

async function setup() {
  const world = await createWorld(db);
  const delivery = new RecordingDelivery();
  const nero = await nfseNero(db, world, { delivery });
  const ctx = await nero.context();
  const send = (numero_pedido: string, formato: 'PDF' | 'XML' | 'AMBOS' = 'PDF') => nero.read(ctx, 'enviar_nota')({ numero_pedido, formato });
  return { world, nero, delivery, send };
}

describe('enviar_nota: precedência da RN29 (T9)', () => {
  it('1. pedido inexistente e venda não confirmada', async () => {
    const { world, send } = await setup();
    expect((await send('99999')).output).toEqual({ ok: false, motivo: 'Pedido 99999 não encontrado' });
    const draft = await salesService(db).create(world.actor, randomUUID(), { customerId: world.customer.id, soldOn: '2026-12-01',
      items: [{ serviceId: world.service.id, quantity: '1.0000', unitPrice: '10.00', discountAmount: '0.00' }], installments: [{ paymentMethod: 'PIX', amount: '10.00', dueOn: '2027-12-05' }] }, 'test:draft');
    expect((await send(draft.orderCode)).output).toEqual({ ok: false, motivo: `O pedido ${draft.orderCode} não está confirmado` });
  });

  it('2. emissão em andamento: situação sem arquivo', async () => {
    const { world, send, delivery } = await setup();
    const sale = await createConfirmedSale(db, world);
    await seedEmission(db, world, sale, { dpsStatus: 'SENDING', number: 1 });
    expect((await send(sale.orderCode)).output).toMatchObject({ ok: true, situacao: 'AGUARDANDO_SEFIN', notas: [] });
    expect(delivery.files).toHaveLength(0);
  });

  it('3. recusa como desfecho mais recente: motivo e, se houver, as vigentes', async () => {
    const { world, send, delivery } = await setup();
    const sale = await createConfirmedSale(db, world);
    await seedEmission(db, world, sale, { dpsStatus: 'REJECTED', number: 1 });
    const result = await send(sale.orderCode);
    expect(result.output).toMatchObject({ ok: true, situacao: 'RECUSADA', notas: [] });
    expect((result.output as { motivoRecusa: string }).motivoRecusa).toBeTruthy();
    expect(delivery.files).toHaveLength(0);
  });

  it('4. vigentes: PDF com legenda de homologação; cancelamento em andamento avisado', async () => {
    const { world, nero, send, delivery } = await setup();
    const sale = await createConfirmedSale(db, world);
    const { document } = await emitAndAuthorize(nero.fiscal, world, sale.id);
    await seedCancellationEvent(db, world, document.id, 'PENDING');
    const result = await send(sale.orderCode);
    expect(result.output).toMatchObject({ ok: true, situacao: 'AUTORIZADA', cancelamentoEmAndamento: true, notas: [{ numero: document.number, ambiente: 'homologação', situacao: 'AUTORIZADA' }] });
    expect(delivery.files).toMatchObject([{ fileName: `nfse-pedido-${sale.orderCode}.pdf`, mimeType: 'application/pdf' }]);
    expect(result.documents).toMatchObject([{ title: `NFS-e ${document.number} do pedido ${sale.orderCode} (homologação, sem valor fiscal)` }]);
    expect(result.memory).not.toContain('Cliente Teste');
  });

  it('5. nenhuma vigente: a última, com a marca CANCELADA', async () => {
    const { world, nero, send, delivery } = await setup();
    const sale = await createConfirmedSale(db, world);
    const { document } = await emitAndAuthorize(nero.fiscal, world, sale.id);
    await db.update(s.nfseDocuments).set({ status: 'CANCELLED', cancelledAt: new Date() }).where(eq(s.nfseDocuments.id, document.id));
    const result = await send(sale.orderCode, 'AMBOS');
    expect(result.output).toMatchObject({ situacao: 'CANCELADA', notas: [{ situacao: 'CANCELADA' }] });
    expect(delivery.files.map((file) => file.fileName)).toEqual([`nfse-pedido-${sale.orderCode}.pdf`, `nfse-${document.number}.xml`]);
    expect(pdfInputs.at(-1)).toEqual([{ status: 'CANCELLED' }]);
    expect(delivery.files[0].bytes.subarray(0, 5).toString('latin1')).toBe('%PDF-');
    expect(result.documents?.[0].title).toContain('(cancelada)');
  });

  it('6. nenhuma nota', async () => {
    const { world, send } = await setup();
    const sale = await createConfirmedSale(db, world);
    expect((await send(sale.orderCode)).output).toMatchObject({ ok: true, situacao: 'SEM_NOTA', notas: [], envio: `O pedido ${sale.orderCode} ainda não tem nota emitida.` });
  });
});

describe('enviar_nota: formatos (RN30, D20)', () => {
  it('XML único vai como .xml; duas notas vão em ZIP com um XML por nota', async () => {
    const { world, nero, send, delivery } = await setup();
    const one = await createConfirmedSale(db, world);
    const { document } = await emitAndAuthorize(nero.fiscal, world, one.id);
    await send(one.orderCode, 'XML');
    expect(delivery.files.at(-1)).toMatchObject({ fileName: `nfse-${document.number}.xml`, mimeType: 'application/xml' });
    const two = await createConfirmedSale(db, world, [{ serviceId: world.service.id, amount: '60.00' }, { serviceId: world.secondService.id, amount: '40.00' }]);
    allowLegacyMultipleServices(nero.fiscal.previews);
    const emission = await previewAndEmit(nero.fiscal, world, two.id);
    for (const dps of await db.select().from(s.nfseDps).where(eq(s.nfseDps.emissionId, emission.id))) await inJob(world.company, () => nero.fiscal.processor.process(world.company, dps.id));
    await send(two.orderCode, 'XML');
    const zip = delivery.files.at(-1)!;
    expect(zip).toMatchObject({ fileName: `nfse-pedido-${two.orderCode}-xml.zip`, mimeType: 'application/zip' });
    expect(Object.keys(unzipSync(new Uint8Array(zip.bytes)))).toHaveLength(2);
  });
});

describe('custo de documentos (D21)', () => {
  it('AMBOS custa 2; com 1 vaga, recusa antes de rodar', () => {
    const tool = createNfseFileTool({ db } as never, new RecordingDelivery());
    expect(tool.documentCost?.({ numero_pedido: '12345', formato: 'AMBOS' })).toBe(2);
    expect(tool.documentCost?.({ numero_pedido: '12345', formato: 'PDF' })).toBe(1);
    expect(documentSlotsExceeded(2, tool, { formato: 'AMBOS' }, 3)).toBe(true);
    expect(documentSlotsExceeded(2, tool, { formato: 'PDF' }, 3)).toBe(false);
    expect(documentSlotsExceeded(3, { ...tool, documentCost: undefined }, {}, 3)).toBe(true);
    expect(documentSlotsExceeded(9, { ...tool, sendsDocument: undefined }, {}, 3)).toBe(false);
  });
});

describe('consultar_venda: bloco notaFiscal (T10)', () => {
  it('nota vigente, sem arquivo, com os campos da 8.5; venda sem nota traz SEM_NOTA', async () => {
    const { world, nero } = await setup();
    const ctx = await nero.context();
    const tool = createSaleDetailTool(db as never, nero.sales, nero.fiscal.issuance);
    const sale = await createConfirmedSale(db, world);
    const { document } = await emitAndAuthorize(nero.fiscal, world, sale.id);
    const result = await tool.run(ctx, { numero_pedido: sale.orderCode });
    expect((result.output as { notaFiscal: unknown }).notaFiscal).toEqual({
      situacao: 'AUTORIZADA', notas: [{ numero: document.number, ambiente: 'homologação', situacao: 'AUTORIZADA', autorizadaEm: expect.any(String) }],
      emAndamento: false, servicosSemNota: 0, substituicaoAberta: false, recusa: null, empresaTravada: false,
    });
    expect(result.documents).toBeUndefined();
    const none = await createConfirmedSale(db, world);
    expect(((await tool.run(ctx, { numero_pedido: none.orderCode })).output as { notaFiscal: { situacao: string; servicosSemNota: number } }).notaFiscal)
      .toMatchObject({ situacao: 'SEM_NOTA', servicosSemNota: 1 });
  });

  it('rascunho leva notaFiscal nula', async () => {
    const { world, nero } = await setup();
    const tool = createSaleDetailTool(db as never, nero.sales, nero.fiscal.issuance);
    const draft = await salesService(db).create(world.actor, randomUUID(), { customerId: world.customer.id, soldOn: '2026-12-01',
      items: [{ serviceId: world.service.id, quantity: '1.0000', unitPrice: '10.00', discountAmount: '0.00' }], installments: [{ paymentMethod: 'PIX', amount: '10.00', dueOn: '2027-12-05' }] }, 'test:draft-detail');
    expect(((await tool.run(await nero.context(), { numero_pedido: draft.orderCode })).output as { notaFiscal: unknown }).notaFiscal).toBeNull();
  });
});
