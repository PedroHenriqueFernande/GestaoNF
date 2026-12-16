// backend/tests/rls/fiscal-seed.ts
// Spec RLS 05, Tarefa 8: A e B nas 14 tabelas fiscais, gravadas pelos fluxos de produto como gestaonf_app (serviços com contexto de empresa),
// mais o volume do F7. Só mundo, venda, série de produção do envio ao contador e certificado novo entram pelo administrador.
import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import type { Sql } from 'postgres';
import { expect } from 'vitest';
import * as s from '@gestaonf/database/schema';
import { SystemDatabaseService } from '../../src/database/system-database.service.js';
import { AccountantXmlCandidates } from '../../src/fiscal/accountant-xml-candidates.js';
import { AccountantXmlDeliveryService } from '../../src/fiscal/accountant-xml-delivery.service.js';
import { CertificateService } from '../../src/fiscal/certificate.service.js';
import { FiscalService } from '../../src/fiscal/fiscal.service.js';
import { addTaxRevisionSchema, createTaxProfileSchema } from '../../src/fiscal/fiscal.schemas.js';
import { NationalNfseClient } from '../../src/fiscal/nfse-national.client.js';
import { NfseDocumentActionsService } from '../../src/fiscal/nfse-document-actions.service.js';
import { NfseEventProcessorService } from '../../src/fiscal/nfse-event-processor.service.js';
import { NfseIssuanceService } from '../../src/fiscal/nfse-issuance.service.js';
import { NfsePreviewService } from '../../src/fiscal/nfse-preview.service.js';
import { NfseProcessorService } from '../../src/fiscal/nfse-processor.service.js';
import { NfseXmlExportService } from '../../src/fiscal/nfse-xml-export.service.js';
import type { NfseEnvironment } from '../../src/fiscal/nfse-environments.js';
import { ACCOUNTANT, emailStack } from '../accountant-xml-fixtures.js';
import { appDatabaseOf, roleClientsOf, type TestDb } from '../helpers/crm-test-env.js';
import { addSeries, createConfirmedSale, createWorld, enableHomologation, seedEmission, sefinStub, testCredential, type SefinRequest, type World } from '../nfse-fixtures.js';
import { asCompany } from './context-kit.js';
import { cloneRows } from './volume-kit.js';

export const FISCAL_TABLES = ['company_fiscal_certificates', 'company_fiscal_certificate_events', 'nfse_series', 'nfse_series_adjustments',
  'nfse_tax_profiles', 'nfse_tax_profile_revisions', 'nfse_dps', 'nfse_previews', 'nfse_emission_requests', 'nfse_documents',
  'nfse_document_events', 'nfse_transmission_attempts', 'nfse_events', 'accountant_xml_deliveries'] as const;

/** Tabelas só com SELECT e INSERT para o app (Spec 05, R6): históricos que nenhum fluxo atualiza nem apaga. */
export const FISCAL_MOVIMENTO = ['nfse_events', 'company_fiscal_certificate_events', 'nfse_series_adjustments', 'nfse_tax_profile_revisions'] as const;

type TestEnv = { db: TestDb; client: Sql };

/**
 * Serviços fiscais como em produção: tudo sobre `gestaonf_app` (a `fiscalServices` de nfse-fixtures usa administrador nas rotas e app só no worker).
 * O certificado é o falso de `fiscalServices` e a SEFIN é a simulada que vier em `call`.
 */
export function appFiscalServices(db: TestDb, world: World, call: ReturnType<typeof sefinStub>) {
  enableHomologation();
  const database = appDatabaseOf(db);
  const certificates = { withSigningCredential: async (_companyId: string, use: (credential: { certificateId: string; key: string; cert: string; pfx: Buffer; passphrase: string }) => Promise<unknown>) =>
    use({ certificateId: world.certificateId, ...testCredential(), pfx: Buffer.alloc(0), passphrase: '' }) };
  const national = new NationalNfseClient();
  Object.assign(national, { call: async (environment: NfseEnvironment, method: 'GET' | 'POST', path: string, _credential: unknown, xml?: string, field?: string) =>
    call({ environment, method, path, url: `${national.configuration(environment)}${path}`, xml, field }) });
  const previews = new NfsePreviewService(database, certificates as never);
  return {
    database, previews,
    issuance: new NfseIssuanceService(database, previews),
    actions: new NfseDocumentActionsService(database, previews),
    events: new NfseEventProcessorService(database, certificates as never, national),
    processor: new NfseProcessorService(database, certificates as never, national, {} as never),
    fiscal: new FiscalService(database),
    certificates: new CertificateService(database),
  };
}

/** Prévia e emissão como usuário da empresa (o guard monta o contexto); devolve a emissão. */
export async function emitAsApp(svc: ReturnType<typeof appFiscalServices>, world: World, saleId: string, requestKey: string = randomUUID()) {
  const preview = await asCompany(world.company, world.owner, () => svc.previews.create(world.company, world.owner, saleId, randomUUID(), {}));
  return asCompany(world.company, world.owner, () => svc.issuance.emit(world.company, world.owner, saleId, preview.id, requestKey));
}

export const monthOf = (now: Date, timeZone: string) => {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit' }).formatToParts(now);
  return { year: Number(parts.find((p) => p.type === 'year')!.value), month: Number(parts.find((p) => p.type === 'month')!.value) };
};

async function seedCompanyFlows(env: TestEnv, world: World) {
  const calls: SefinRequest[] = [];
  const svc = appFiscalServices(env.db, world, sefinStub(calls));
  const as = <T>(userId: string | null, fn: () => PromiseLike<T>) => asCompany(world.company, userId, fn);
  const dpsOf = async (emissionId: string) => (await env.db.select().from(s.nfseDps).where(eq(s.nfseDps.emissionId, emissionId)))[0];

  // Venda 1: prévia, emissão e processamento autorizado (nfse_previews, nfse_emission_requests, nfse_dps, nfse_events, nfse_transmission_attempts, nfse_documents).
  const sale = await createConfirmedSale(env.db, world);
  const preview = await as(world.owner, () => svc.previews.create(world.company, world.owner, sale.id, randomUUID(), {}));
  const emission = await as(world.owner, () => svc.issuance.emit(world.company, world.owner, sale.id, preview.id, randomUUID()));
  const dps = await dpsOf(emission.id);
  await as(null, () => svc.processor.process(world.company, dps.id));
  const [document] = await env.db.select().from(s.nfseDocuments).where(eq(s.nfseDocuments.dpsId, dps.id));
  if (!document) throw new Error('O seed fiscal esperava a nota autorizada');

  // Envio manual ao contador (accountant_xml_deliveries). A elegibilidade exige nota de PRODUÇÃO: o administrador grava só essa nota
  // (série de produção própria, empresa continua em homologação); o envio em si é o serviço real como app.
  await env.db.update(s.companies).set({ accountingEmail: ACCOUNTANT }).where(eq(s.companies.id, world.company));
  const productionSeries = await addSeries(env.db, world, 'PRODUCTION', 3);
  const productionSale = await createConfirmedSale(env.db, world);
  await seedEmission(env.db, world, productionSale, { dpsStatus: 'AUTHORIZED', number: 1, series: productionSeries });
  const stack = emailStack(env.db);
  const database = appDatabaseOf(env.db);
  const deliveries = new AccountantXmlDeliveryService(database, new NfseXmlExportService(database), stack.emails, stack.provider,
    new AccountantXmlCandidates(new SystemDatabaseService(roleClientsOf(env.db).systemClient)));
  const [company] = await env.db.select({ timezone: s.companies.timezone }).from(s.companies).where(eq(s.companies.id, world.company));
  await as(world.owner, () => deliveries.sendManual(world.company, world.owner, randomUUID(), monthOf(new Date(), company.timezone)));

  // Cancelamento: pedido e processamento do evento (nfse_document_events), em contexto de job.
  const event = await as(world.owner, () => svc.actions.requestCancellation(world.company, world.owner, document.id, randomUUID(),
    { reasonCode: '1', reasonText: 'Erro de digitação no valor', cancelSale: false }));
  const outcome = await as(null, () => svc.events.process(world.company, event.id));
  if (outcome !== 'DONE') throw new Error(`Evento de cancelamento não registrado no seed: ${outcome}`);

  // Segunda venda: emitida e deixada sem processar (pendência do F7).
  const pendingSale = await createConfirmedSale(env.db, world);
  const pendingPreview = await as(world.owner, () => svc.previews.create(world.company, world.owner, pendingSale.id, randomUUID(), {}));
  const pendingEmission = await as(world.owner, () => svc.issuance.emit(world.company, world.owner, pendingSale.id, pendingPreview.id, randomUUID()));
  const pending = await dpsOf(pendingEmission.id);

  // Perfil tributário e revisão (nfse_tax_profiles, nfse_tax_profile_revisions); depois da emissão, para não mexer na tributação dela.
  const revision = { effectiveFrom: '2026-01-01', issRatePercent: '2.0000', inssRatePercent: null, issWithholdingSuggestion: null, notes: null };
  const profile = await as(world.owner, () => svc.fiscal.createTaxProfile(world.company, world.owner,
    createTaxProfileSchema.parse({ name: 'Regra da empresa', scope: 'COMPANY', serviceId: null, municipalityIbgeCode: null, isDefault: true, revision })));
  await as(world.owner, () => svc.fiscal.addTaxRevision(world.company, world.owner, profile.id,
    addTaxRevisionSchema.parse({ ...revision, effectiveFrom: '2026-06-01', issRatePercent: '3.0000', expectedVersion: 1 })));

  // Ajuste do próximo número da série (nfse_series_adjustments): a série já tem histórico, então só o aumento é aceito.
  const [series] = await env.db.select().from(s.nfseSeries).where(eq(s.nfseSeries.id, world.series.id));
  await as(world.owner, () => svc.fiscal.editSeries(world.company, world.owner, series.id, { expectedVersion: series.version, nextNumber: String(series.nextNumber + 10n) }));

  // Por último, o certificado é desativado pelo serviço real (company_fiscal_certificate_events); o administrador instala outro ACTIVE.
  await as(world.owner, () => svc.certificates.disable(world.company, world.owner));
  await env.db.insert(s.companyFiscalCertificates).values({ companyId: world.company, subjectTaxId: world.issuerTaxId, fingerprintSha256: 'b'.repeat(64), serialNumber: '02',
    subjectSummary: 'CN=Teste', issuerSummary: 'CN=Teste', notBefore: new Date(Date.now() - 86400000), notAfter: new Date(Date.now() + 365 * 86400000),
    encryptedPayload: 'x', encryptionKeyId: 'v1', createdByUserId: world.owner });

  return { sale, preview, emission, document, event, pendingSale, pendingDps: pending };
}

/**
 * A e B com todas as 14 tabelas fiscais preenchidas pelos caminhos do produto. Devolve também as ids que o volume e as pendências usam.
 * Pré-condição: banco isolado totalmente migrado (createIsolatedDatabase).
 */
export async function seedFiscal(env: TestEnv) {
  const worldA = await createWorld(env.db);
  const worldB = await createWorld(env.db);
  const flowA = await seedCompanyFlows(env, worldA);
  const flowB = await seedCompanyFlows(env, worldB);
  return {
    a: worldA.company, b: worldB.company, worldA, worldB, saleA: flowA.sale, saleB: flowB.sale,
    documentA: flowA.document, documentB: flowB.document, eventA: flowA.event, eventB: flowB.event, pendingA: flowA.pendingDps,
    previewA: flowA.preview.id, previewB: flowB.preview.id,
  };
}

export async function assertFiscalCoverage(client: Sql, companies: string[]) {
  for (const table of FISCAL_TABLES) {
    const rows = await client.unsafe(`select company_id::text as id from public."${table}" where company_id = any($1::uuid[]) group by 1`, [companies]);
    expect(rows.map((row) => row.id).sort(), table).toEqual([...companies].sort());
  }
}

/**
 * Spec 05, R12: volume (A 1500 e B 6000 cópias da árvore da emissão autorizada) e VACUUM ANALYZE. FKs desligadas só no seed (superusuário local);
 * os ids dos filhos são md5(nova prévia || id antigo), o que preserva as FKs por construção. As chaves únicas ganham o número da cópia.
 * As DPS clonadas ficam no estado da modelo (AUTHORIZED): as pendências do volume são só as do seed, como em produção.
 */
export async function seedFiscalVolume(client: Sql, plan: { companyId: string; previewId: string; copies: number }[]) {
  await client.begin(async (tx) => {
    await tx`set local session_replication_role = replica`;
    for (const { companyId, previewId, copies } of plan) {
      const sale = `(select sale_id from nfse_previews where id = '${previewId}')`;
      await tx`create temp table vol on commit drop as
        select gen_random_uuid() as id, row_number() over (order by x) as n, lpad(x::text, 5, '0') as code from generate_series(10000, 99999) x
        where not exists (select 1 from sale_order_codes o where o.company_id = ${companyId} and o.order_code = lpad(x::text, 5, '0'))
        order by x limit ${copies}`;
      const remap = (col: string) => `md5(v.id::text || r.${col}::text)::uuid`;
      const optional = (col: string) => `case when r.${col} is null then null else ${remap(col)} end`;
      const keyed = (col: string) => `md5(r.${col}::text || v.n::text)::uuid`;
      const emissions = `select id from nfse_emission_requests where preview_id = '${previewId}'`;
      const dps = `select id from nfse_dps where emission_id in (${emissions})`;
      const documents = `select id from nfse_documents where dps_id in (${dps})`;
      const events = `select id from nfse_document_events where document_id in (${documents})`;
      // Cada cópia ganha a sua venda (uma árvore por venda): remap(sale_id) nas cópias é igual ao remap(id) da venda clonada, e as FKs se preservam.
      await cloneRows(tx, 'sales', `vol v join sales r on r.id = ${sale}`, { id: remap('id'), order_code: 'v.code', idempotency_key: 'v.id' });
      await cloneRows(tx, 'sale_order_codes', `vol v join sale_order_codes r on r.company_id = '${companyId}' and r.sale_id = ${sale}`,
        { sale_id: remap('sale_id'), order_code: 'v.code' });
      await cloneRows(tx, 'nfse_previews', `vol v join nfse_previews r on r.id = '${previewId}'`, { id: 'v.id', sale_id: remap('sale_id'), request_key: keyed('request_key') });
      await cloneRows(tx, 'nfse_emission_requests', `vol v join nfse_emission_requests r on r.preview_id = '${previewId}'`,
        { id: remap('id'), preview_id: 'v.id', sale_id: remap('sale_id'), request_key: keyed('request_key'), previous_emission_id: optional('previous_emission_id'), notice_closed_at: 'now()' });
      await cloneRows(tx, 'nfse_dps', `vol v join nfse_dps r on r.emission_id in (${emissions})`,
        { id: remap('id'), emission_id: remap('emission_id'), source_sale_id: optional('source_sale_id'), dps_number: '100000 + v.n', request_key: keyed('request_key'),
          identifier: `left(r.identifier, 30) || lpad((100000 + v.n)::text, 15, '0')` });
      await cloneRows(tx, 'nfse_documents', `vol v join nfse_documents r on r.dps_id in (${dps})`,
        { id: remap('id'), dps_id: remap('dps_id'), access_key: `left(r.access_key, 23) || lpad((100000 + v.n)::text, 27, '0')`, number: `(100000 + v.n)::text`,
          authorized_at: `now() - (v.n % 60) * interval '1 minute'`, environment: `'PRODUCTION'`, status: `'AUTHORIZED'`, substituted_by_document_id: optional('substituted_by_document_id') });
      await cloneRows(tx, 'nfse_document_events', `vol v join nfse_document_events r on r.document_id in (${documents})`,
        { id: remap('id'), document_id: remap('document_id'), identifier: `left(r.identifier, 50) || lpad(v.n::text, 9, '0')`, request_key: keyed('request_key'), notice_closed_at: 'now()' });
      await cloneRows(tx, 'nfse_events', `vol v join nfse_events r on r.emission_id in (${emissions})`,
        { id: remap('id'), emission_id: remap('emission_id'), dps_id: optional('dps_id') });
      await cloneRows(tx, 'nfse_transmission_attempts', `vol v join nfse_transmission_attempts r on r.dps_id in (${dps}) or r.document_event_id in (${events})`,
        { id: remap('id'), dps_id: optional('dps_id'), document_event_id: optional('document_event_id') });
      await cloneRows(tx, 'accountant_xml_deliveries', `vol v join accountant_xml_deliveries r on r.company_id = '${companyId}'`,
        { id: 'v.id', request_key: keyed('request_key'), trigger: `'MANUAL'` });
      await tx`drop table vol`;
    }
  });
  for (const table of [...FISCAL_TABLES, 'sales', 'sale_order_codes']) await client.unsafe(`vacuum analyze public."${table}"`);
}
