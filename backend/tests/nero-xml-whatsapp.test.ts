// Ferramenta enviar_xmls_whatsapp (Spec Nero XMLs 7.1, RN1 a RN9, RN22).
import { Logger } from '@nestjs/common';
import { unzipSync } from 'fflate';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { WahaStagingError } from '../src/assistant/documents/waha-pdf-staging.service.js';
import { NeroDocumentDelivery, type UploadedDocument } from '../src/assistant/documents/document-delivery.js';
import { XML_WHATSAPP_TOO_LARGE } from '../src/assistant/tools/xml-tools.js';
import { ACCOUNTANT, productionWorld, seedDocument } from './accountant-xml-fixtures.js';
import { seedMember } from './helpers/crm-test-env.js';
import { contextFor, xmlNero } from './helpers/nero-xml-kit.js';
import { createIsolatedDatabase } from './nfse-fixtures.js';

let env: Awaited<ReturnType<typeof createIsolatedDatabase>>;
beforeAll(async () => { env = await createIsolatedDatabase('nero_xml_wa'); });
afterAll(async () => { await env?.drop(); });
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });
const NOV = { ano: 2026, mes: 11 };
const at = new Date('2026-11-10T12:00:00Z');

class TooLargeDelivery extends NeroDocumentDelivery {
  constructor() { super(undefined as never, undefined as never, undefined as never); }
  override async upload(): Promise<UploadedDocument> { throw new WahaStagingError('TOO_LARGE'); }
}

describe('enviar_xmls_whatsapp', () => {
  it('entrega o zip do mês ao usuário com o nome do site, só produção autorizada, e memória sem e-mail', async () => {
    const { world, sale } = await productionWorld(env.db);
    await seedDocument(env.db, world, sale, { number: 1, authorizedAt: at });
    await seedDocument(env.db, world, sale, { number: 2, authorizedAt: at });
    await seedDocument(env.db, world, sale, { number: 3, authorizedAt: at, environment: 'HOMOLOGATION' });
    await seedDocument(env.db, world, sale, { number: 4, authorizedAt: at, status: 'CANCELLED' });
    const nero = xmlNero(env.db);
    const ctx = await contextFor(env.db, world);
    const result = await nero.read(ctx, 'enviar_xmls_whatsapp')(NOV);
    const fileName = `XMLs-${world.issuerTaxId}-2026-11.zip`;
    expect(result.output).toEqual({ ok: true, mes: '11/2026', notas: 2, arquivo: fileName, envio: 'o arquivo segue junto com a sua resposta' });
    expect(result.memory).toBe('XMLs de 11/2026 enviados pelo WhatsApp: 2 notas');
    expect(result.documents).toEqual([expect.objectContaining({ kind: 'WAHA_STAGED', mimeType: 'application/zip', fileName, title: 'XMLs das NFS-e de 11/2026' })]);
    expect(nero.delivery.files).toHaveLength(1);
    expect(nero.delivery.files[0]).toMatchObject({ fileName, mimeType: 'application/zip' });
    expect(Object.keys(unzipSync(new Uint8Array(nero.delivery.files[0].bytes)))).toHaveLength(2);
    expect(JSON.stringify([result.output, result.memory])).not.toContain(ACCOUNTANT);
  });

  it('mês corrente vai sem aviso; mês futuro e mês vazio recusam com o texto do site, sem arquivo', async () => {
    const { world, sale } = await productionWorld(env.db);
    await seedDocument(env.db, world, sale, { number: 1, authorizedAt: new Date() });
    const [year, month] = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit' }).format(new Date()).split('-').map(Number);
    const nero = xmlNero(env.db);
    const ctx = await contextFor(env.db, world);
    const current = await nero.read(ctx, 'enviar_xmls_whatsapp')({ ano: year, mes: month });
    expect(current.output).toMatchObject({ ok: true, notas: 1 });
    const future = await nero.read(ctx, 'enviar_xmls_whatsapp')({ ano: 2100, mes: 1 });
    expect(future).toMatchObject({ output: { ok: false, mes: '01/2100', motivo: 'Escolha um mês que já começou.' }, memory: 'XMLs de 01/2100 não enviados: Escolha um mês que já começou.' });
    const empty = await nero.read(ctx, 'enviar_xmls_whatsapp')({ ano: 2026, mes: 10 });
    expect(empty.output).toEqual({ ok: false, mes: '10/2026', motivo: 'Não há XMLs autorizados no período 10/2026.' });
    expect(nero.delivery.files).toHaveLength(1);
  });

  it('acima do teto do staging recusa com M3 sem preparar arquivo; recusa TOO_LARGE do staging também vira M3', async () => {
    const { world, sale } = await productionWorld(env.db);
    await seedDocument(env.db, world, sale, { number: 1, authorizedAt: at });
    vi.stubEnv('NERO_WAHA_PDF_MAX_BYTES', '50');
    const nero = xmlNero(env.db);
    const ctx = await contextFor(env.db, world);
    expect((await nero.read(ctx, 'enviar_xmls_whatsapp')(NOV)).output).toEqual({ ok: false, mes: '11/2026', motivo: XML_WHATSAPP_TOO_LARGE });
    expect(nero.delivery.files).toHaveLength(0);
    vi.unstubAllEnvs();
    const staged = xmlNero(env.db, { delivery: new TooLargeDelivery() });
    expect((await staged.read(ctx, 'enviar_xmls_whatsapp')(NOV)).output).toEqual({ ok: false, mes: '11/2026', motivo: XML_WHATSAPP_TOO_LARGE });
  });

  it('usa só a empresa da conversa', async () => {
    const a = await productionWorld(env.db);
    await seedDocument(env.db, a.world, a.sale, { number: 1, authorizedAt: at });
    const b = await productionWorld(env.db);
    const nero = xmlNero(env.db);
    const result = await nero.read(await contextFor(env.db, b.world), 'enviar_xmls_whatsapp')(NOV);
    expect(result.output).toMatchObject({ ok: false, motivo: 'Não há XMLs autorizados no período 11/2026.' });
  });

  it('aparece só com fiscal.xml_export; argumentos fora do contrato são recusados', async () => {
    const { world } = await productionWorld(env.db);
    const nero = xmlNero(env.db);
    const seed = { accountId: world.actor.accountId, companyId: world.company };
    const without = await contextFor(env.db, world, await seedMember(env.db, seed, 'COLLABORATOR', ['company.access']));
    expect(nero.registry.readTools(without).map((tool) => tool.name)).not.toContain('enviar_xmls_whatsapp');
    const withPermission = await contextFor(env.db, world, await seedMember(env.db, seed, 'COLLABORATOR', ['fiscal.xml_export']));
    expect(nero.registry.readTools(withPermission).map((tool) => tool.name)).toContain('enviar_xmls_whatsapp');
    const run = nero.read(withPermission, 'enviar_xmls_whatsapp');
    await expect(run({ ano: 2026, mes: 13 })).rejects.toThrow();
    await expect(run({ ano: 2026, mes: 11, email: 'x@example.test' })).rejects.toThrow();
  });

  it('o log do envio não leva nome de arquivo nem e-mail', async () => {
    const { world, sale } = await productionWorld(env.db);
    await seedDocument(env.db, world, sale, { number: 1, authorizedAt: at });
    const spy = vi.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    const ctx = await contextFor(env.db, world);
    await xmlNero(env.db).read(ctx, 'enviar_xmls_whatsapp')(NOV);
    const events = spy.mock.calls.map(([payload]) => payload as Record<string, unknown>).filter((payload) => payload?.event === 'nero_xml_whatsapp_sent');
    expect(events).toEqual([{ event: 'nero_xml_whatsapp_sent', companyId: world.company, runId: ctx.runId, period: '2026-11', documentCount: 1, sizeBytes: expect.any(Number) }]);
    expect(JSON.stringify(events)).not.toMatch(/XMLs-|@/);
  });
});
