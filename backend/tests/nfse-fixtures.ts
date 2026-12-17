import { randomUUID } from 'node:crypto';
import forge from 'node-forge';
import { and, eq, lt, sql } from 'drizzle-orm';
import * as s from '@gestaonf/database/schema';
import { ALL_PERMISSIONS } from '@gestaonf/permissions';
import { adminContextDatabaseOf, appDatabaseOf, createTestDatabase, roleClientsOf, type TestDb } from './helpers/crm-test-env.js';
import { NFSE_ENVIRONMENTS, type NfseEnvironment } from '../src/fiscal/nfse-environments.js';
import { SalesService } from '../src/sales/sales.service.js';
import { FiscalService } from '../src/fiscal/fiscal.service.js';
import type { DatabaseService } from '../src/database/database.module.js';
import { resolveActor } from '../src/permissions/permission-resolver.js';
import type { NfseSnapshot } from '../src/fiscal/nfse.types.js';
import { lockCompanyForFiscalWork } from '../src/fiscal/company-fiscal-lock.js';
import { NfsePreviewService } from '../src/fiscal/nfse-preview.service.js';
import { NfseIssuanceService } from '../src/fiscal/nfse-issuance.service.js';
import { NationalNfseClient } from '../src/fiscal/nfse-national.client.js';
import { NfseDocumentActionsService } from '../src/fiscal/nfse-document-actions.service.js';
import { NfseEventProcessorService } from '../src/fiscal/nfse-event-processor.service.js';
import { NationalTransportError } from '../src/fiscal/nfse-national.client.js';
import { NfseReadinessService } from '../src/fiscal/nfse-readiness.service.js';
import { NfseProcessorService } from '../src/fiscal/nfse-processor.service.js';
import { SalesPaymentsService } from '../src/sales/sales-payments.service.js';
import { SaleNfseCancellationService } from '../src/sales/sale-nfse-cancellation.service.js';
import { NfseWorkerService } from '../src/jobs/nfse-worker.service.js';
import { NfseOutbox } from '../src/jobs/nfse-outbox.js';
import { NfseAlertCandidates } from '../src/fiscal/nfse-alert-candidates.js';
import { SystemDatabaseService } from '../src/database/system-database.service.js';
import { seedExemptPlan } from './helpers/billing-seed.js';
import { currentContext, runWithContext } from '../src/database/tenant-context.js';
import { asCompany, companyContext, withCallerContext } from './rls/context-kit.js';

export type { TestDb };
let cnpjCounter = 10000000;
/** Valid CNPJ (with check digits), unique per call, so series identities never collide between tests. */
export function newCnpj() {
  const base = `${++cnpjCounter}0001`.split('').map(Number);
  const digit = (digits: number[]) => { const weights = digits.length === 12 ? [5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2] : [6, 5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2]; const sum = digits.reduce((total, d, i) => total + d * weights[i], 0) % 11; return sum < 2 ? 0 : 11 - sum; };
  const first = digit(base); const second = digit([...base, first]);
  return [...base, first, second].join('');
}
export const CUSTOMER_TAX_ID = '52998224725';
export const CITY = '3304557';
export const NATIONAL_TAX_CODE = '100101';

/** Banco isolado com todas as migrações (reusa o helper que carrega o .env da raiz). */
export async function createIsolatedDatabase(prefix: string) {
  const database = await createTestDatabase(prefix);
  try { await database.migrate(); } catch (error) { await database.drop(); throw error; }
  return { db: database.db, client: database.client, drop: database.drop };
}

/** `withCallerContext` com o tipo do próprio serviço (o proxy só acrescenta o contexto; InContext quebraria quem passa o serviço a outro construtor). */
const withActorContext = <T extends object>(service: T): T => withCallerContext(service) as unknown as T;
/** Administrador, só para semear num banco parado numa migration antiga (sem os grants nem a RLS atuais), como a migração 0069. */
export function legacyAdminSalesService(db: TestDb) {
  return new SalesService({ db } as unknown as DatabaseService, { syncSaleInTx: async () => undefined } as never, { resolveTax: async () => null } as never);
}
export function salesService(db: TestDb) {
  const files = { syncSaleInTx: async () => undefined };
  // Resolve o controle tributário de verdade: a venda criada depois do `setMeEpp` leva a alíquota do controle padrão no tax_snapshot (Spec Anexo IV D9).
  const fiscal = new FiscalService(appDatabaseOf(db));
  return withActorContext(new SalesService(appDatabaseOf(db), files as never, fiscal as never));
}

/** Company, owner, customer, service and active homologation series. */
export async function createWorld(db: TestDb, environment: 'HOMOLOGATION' | 'PRODUCTION' = 'HOMOLOGATION', options: { ownerActor?: 'literal' } = {}) {
  const [owner, other] = (await db.insert(s.users).values(['Owner', 'Other'].map(name => ({ name, email: `${randomUUID()}@example.test`, emailVerifiedAt: new Date() }))).returning()).map(u => u.id);
  const issuerTaxId = newCnpj();
  const [account] = await db.insert(s.accounts).values({ ownerUserId: owner, name: 'Conta de teste', status: 'ACTIVE', requestKey: randomUUID(), requestHash: '0'.repeat(64) }).returning();
  await db.insert(s.accountSubscriptions).values({ accountId: account.id, status: 'ACTIVE', source: 'LEGACY_DEV' });
  const accountId = account.id;
  const [company, otherCompany] = (await db.insert(s.companies).values([
    { accountId, tradeName: 'Empresa Teste', legalName: 'Empresa Teste LTDA', kind: 'PJ', taxId: issuerTaxId, cityIbgeCode: CITY, countryCode: 'BR', simplesNationalOption: '2', nfseEnvironment: environment },
    { accountId, tradeName: 'Empresa B', kind: 'PJ' },
  ]).returning()).map(c => c.id);
  await seedExemptPlan(db, { accountId, companyId: company, ownerId: owner });
  await seedExemptPlan(db, { accountId, companyId: otherCompany, ownerId: owner });
  await db.insert(s.companyUsers).values([{ companyId: company, userId: owner, role: 'OWNER' }, { companyId: otherCompany, userId: other, role: 'OWNER' }]);
  await db.insert(s.accountMembers).values({ accountId, userId: other, roleLabel: 'OWNER', permissions: [...ALL_PERMISSIONS] });
  // `literal`: banco parado numa migration anterior à 0083 (teste de migration), sem o resolvedor DEFINER; o titular tem todas as permissões.
  const actor = options.ownerActor === 'literal'
    ? { userId: owner, companyId: company, accountId, accountOwner: true, permissions: new Set(ALL_PERMISSIONS), access: 'OPERATIONAL' as const }
    : await resolveActor(appDatabaseOf(db).db, owner, company);
  if (!actor) throw new Error('Vínculo do titular inválido na fixture fiscal');
  const [customer] = await db.insert(s.customers).values({ companyId: company, kind: 'PF', name: 'Cliente Teste', taxId: CUSTOMER_TAX_ID, countryCode: 'BR' }).returning();
  const [service] = await db.insert(s.services).values({ companyId: company, name: 'Consultoria', nationalTaxCode: NATIONAL_TAX_CODE }).returning();
  const [series] = await db.insert(s.nfseSeries).values({ companyId: company, environment, issuerTaxIdSnapshot: issuerTaxId, municipalityIbgeCode: CITY, seriesNumber: 1, initialNumber: 1n, nextNumber: 1n, isDefault: true, createdByUserId: owner }).returning();
  const [secondService] = await db.insert(s.services).values({ companyId: company, name: 'Treinamento', nationalTaxCode: '100102' }).returning();
  const [certificate] = await db.insert(s.companyFiscalCertificates).values({ companyId: company, subjectTaxId: issuerTaxId, fingerprintSha256: 'a'.repeat(64), serialNumber: '01', subjectSummary: 'CN=Teste', issuerSummary: 'CN=Teste', notBefore: new Date(Date.now() - 86400000), notAfter: new Date(Date.now() + 365 * 86400000), encryptedPayload: 'x', encryptionKeyId: 'v1', createdByUserId: owner }).returning();
  return { owner, actor, other, company, otherCompany, customer, service, secondService, series, issuerTaxId, certificateId: certificate.id };
}

/** Confirmed sale built through the real SalesService, so snapshots and totals are authentic. */
/** Competência fixa de 2026: a suíte é permanente e não pode quebrar com a regra de 2027 (D1). */
export const COMPETENCE = '2026-12-01';
export async function createConfirmedSale(db: TestDb, world: Awaited<ReturnType<typeof createWorld>>, lines: Array<{ serviceId: string; amount: string }> = [{ serviceId: world.service.id, amount: '100.00' }], sales: SalesService = salesService(db)) {
  const total = lines.reduce((sum, line) => sum + Math.round(Number(line.amount) * 100), 0);
  const asOwner = <T>(fn: () => PromiseLike<T>) => asCompany(world.company, world.owner, fn);
  const draft = await asOwner(() => sales.create(world.actor, randomUUID(), {
    customerId: world.customer.id, soldOn: COMPETENCE,
    items: lines.map(line => ({ serviceId: line.serviceId, quantity: '1.0000', unitPrice: line.amount, discountAmount: '0.00' })),
    installments: [{ paymentMethod: 'PIX', amount: (total / 100).toFixed(2), dueOn: '2027-12-05' }],
  }, 'test:nfse-create'));
  await asOwner(() => sales.confirm(world.actor, draft.id, { expectedVersion: draft.version, initialReceipts: [] }, 'test:nfse-confirm'));
  return asOwner(() => sales.get(world.company, draft.id));
}

export type World = Awaited<ReturnType<typeof createWorld>>;
export type Sale = Awaited<ReturnType<typeof createConfirmedSale>>;
type Series = typeof s.nfseSeries.$inferSelect;
export async function addSeries(db: TestDb, world: World, environment: 'HOMOLOGATION' | 'PRODUCTION', seriesNumber = 2) {
  const [series] = await db.insert(s.nfseSeries).values({ companyId: world.company, environment, issuerTaxIdSnapshot: world.issuerTaxId, municipalityIbgeCode: CITY, seriesNumber, initialNumber: 1n, nextNumber: 1n, isDefault: true, createdByUserId: world.owner }).returning();
  return series;
}
export async function setCompanyEnvironment(db: TestDb, world: World, environment: 'HOMOLOGATION' | 'PRODUCTION') {
  await db.update(s.companies).set({ nfseEnvironment: environment }).where(eq(s.companies.id, world.company));
}
/** Controle tributário do item simulado direto no `tax_snapshot` (sobrescreve o que o fixture de venda resolveria). */
export const setItemsTax = (db: TestDb, saleId: string, tax: Record<string, unknown>) =>
  db.execute(sql`UPDATE sale_items SET tax_snapshot = ${JSON.stringify(tax)}::jsonb WHERE sale_id = ${saleId}`);
/**
 * ME/EPP (opção 3). Com `simplesTotalTaxPercent`, a Alíquota do Simples fica só no controle tributário (Spec Anexo IV D9): garante um controle
 * padrão de empresa inteira ativo, vigente desde 2000-01-01, com a alíquota, e grava a reserva legada nos itens que já existem
 * (o fixture de venda não resolve controle). A empresa não recebe a alíquota; para vendas criadas depois, use `setItemsTax`.
 */
export async function setMeEpp(db: TestDb, world: World, simplesTotalTaxPercent: string | null) {
  await db.update(s.companies).set({ simplesNationalOption: '3', simplesTaxationRegime: '1' }).where(eq(s.companies.id, world.company));
  if (simplesTotalTaxPercent === null) return;
  const [existing] = await db.select().from(s.nfseTaxProfiles).where(and(eq(s.nfseTaxProfiles.companyId, world.company), eq(s.nfseTaxProfiles.scope, 'COMPANY'), eq(s.nfseTaxProfiles.isDefault, true), eq(s.nfseTaxProfiles.status, 'ACTIVE')));
  if (existing) {
    await db.update(s.nfseTaxProfileRevisions).set({ simplesTotalTaxPercent }).where(eq(s.nfseTaxProfileRevisions.profileId, existing.id));
  } else {
    const [profile] = await db.insert(s.nfseTaxProfiles).values({ companyId: world.company, name: 'Padrão', scope: 'COMPANY', isDefault: true, createdByUserId: world.owner }).returning();
    await db.insert(s.nfseTaxProfileRevisions).values({ companyId: world.company, profileId: profile.id, revision: 1, effectiveFrom: '2000-01-01', simplesTotalTaxPercent, createdByUserId: world.owner });
  }
  await db.update(s.saleItems).set({ legacySimplesTotalTaxPercent: simplesTotalTaxPercent }).where(eq(s.saleItems.companyId, world.company));
}
const hex = (n: number) => String(n).padStart(64, '0').replace(/0/g, 'a').slice(0, 64);

export function accessKey(taxId: string, n: number) { return `${CITY}22${taxId}${String(n).padStart(27, '0')}`; }

/** Inserts an emission with one DPS (and optionally an official document) for the sale, in the requested state. */
export async function seedEmission(db: TestDb, world: World, sale: Sale, opts: { dpsStatus: 'RESERVED' | 'READY' | 'SENDING' | 'UNKNOWN' | 'REJECTED' | 'AUTHORIZED'; number: number; previousEmissionId?: string; kind?: 'ISSUE' | 'SUBSTITUTION'; substitutesDocumentId?: string; documentStatus?: 'AUTHORIZED' | 'CANCELLED' | 'SUBSTITUTED'; itemIds?: string[]; substitutionOpen?: { reasonCode: string; reasonText: string | null; saleVersion: number }; series?: Series }) {
  const series = opts.series ?? world.series;
  const itemIds = opts.itemIds ?? sale.items.map(i => i.id);
  const snapshot = { schemaVersion: 1, saleId: sale.id, saleVersion: sale.version, groups: [{ key: 'g1', items: itemIds.map(id => ({ id })) }] } as unknown as NfseSnapshot;
  const [preview] = await db.insert(s.nfsePreviews).values({ companyId: world.company, saleId: sale.id, saleVersion: sale.version, requestKey: randomUUID(), requestHash: hex(1), snapshotHash: hex(2), snapshot: snapshot as unknown as Record<string, unknown>, createdByUserId: world.owner }).returning();
  const [emission] = await db.insert(s.nfseEmissionRequests).values({ companyId: world.company, saleId: sale.id, previewId: preview.id, environment: series.environment, requestKey: randomUUID(), requestHash: hex(3), createdByUserId: world.owner, kind: opts.kind ?? 'ISSUE', previousEmissionId: opts.previousEmissionId ?? null, substitutesDocumentId: opts.substitutesDocumentId ?? null }).returning();
  const [dps] = await db.insert(s.nfseDps).values({ companyId: world.company, seriesId: series.id, environment: series.environment, issuerTaxIdSnapshot: world.issuerTaxId, municipalityIbgeCode: CITY, seriesNumber: series.seriesNumber, dpsNumber: BigInt(opts.number), sourceSaleId: sale.id, emissionId: emission.id, groupKey: 'g1',
    identifier: `DPS${CITY}2${world.issuerTaxId}${String(series.seriesNumber).padStart(5, '0')}${String(opts.number).padStart(15, '0')}`, snapshot: snapshot as unknown as Record<string, unknown>, requestKey: randomUUID(), requestHash: hex(4), status: opts.dpsStatus, createdByUserId: world.owner }).returning();
  // The real issuance advances the series counter; keep the seeded data consistent with it.
  await db.update(s.nfseSeries).set({ nextNumber: BigInt(opts.number) + 1n }).where(and(eq(s.nfseSeries.id, series.id), lt(s.nfseSeries.nextNumber, BigInt(opts.number) + 1n)));
  let document: typeof s.nfseDocuments.$inferSelect | undefined;
  if (opts.dpsStatus === 'AUTHORIZED') {
    [document] = await db.insert(s.nfseDocuments).values({ companyId: world.company, dpsId: dps.id, environment: series.environment, accessKey: accessKey(world.issuerTaxId, opts.number), number: String(opts.number), officialXml: '<NFSe/>', xmlSha256: hex(5), authorizedAt: new Date(), status: opts.documentStatus ?? 'AUTHORIZED',
      ...(opts.substitutionOpen ? { substitutionReasonCode: opts.substitutionOpen.reasonCode, substitutionReasonText: opts.substitutionOpen.reasonText, substitutionOpenedByUserId: world.owner, substitutionOpenedAt: new Date(), substitutionSaleVersion: opts.substitutionOpen.saleVersion } : {}) }).returning();
  }
  return { emission, dps, document };
}

export async function seedCancellationEvent(db: TestDb, world: World, documentId: string, status: 'PENDING' | 'READY' | 'SENDING' | 'UNKNOWN' | 'REGISTERED' | 'REJECTED') {
  const [document] = await db.select().from(s.nfseDocuments).where(and(eq(s.nfseDocuments.companyId, world.company), eq(s.nfseDocuments.id, documentId)));
  const [event] = await db.insert(s.nfseDocumentEvents).values({ companyId: world.company, documentId, environment: document.environment, eventType: '101101', reasonCode: '1', reasonText: 'Erro de digitação no valor', identifier: `PRE${document.accessKey}101101`, status, requestKey: randomUUID(), requestHash: hex(6), createdByUserId: world.owner }).returning();
  return event;
}

let cachedCredential: { key: string; cert: string } | undefined;
export function testCredential() {
  if (cachedCredential) return cachedCredential;
  const keys = forge.pki.rsa.generateKeyPair(2048);
  const cert = forge.pki.createCertificate();
  cert.publicKey = keys.publicKey; cert.serialNumber = '01';
  cert.validity.notBefore = new Date(Date.now() - 60000); cert.validity.notAfter = new Date(Date.now() + 86400000);
  const attrs = [{ name: 'commonName', value: 'GESTAONF TESTE' }];
  cert.setSubject(attrs); cert.setIssuer(attrs); cert.sign(keys.privateKey, forge.md.sha256.create());
  return cachedCredential = { key: forge.pki.privateKeyToPem(keys.privateKey), cert: forge.pki.certificateToPem(cert) };
}

/** PFX do certificado de teste, no mesmo formato usado em tests/certificate-pfx.test.ts. */
export function testPfx() {
  const { key, cert } = testCredential();
  const asn1 = forge.pkcs12.toPkcs12Asn1(forge.pki.privateKeyFromPem(key), [forge.pki.certificateFromPem(cert)], 'teste', { algorithm: 'aes256' });
  return { pfx: Buffer.from(forge.asn1.toDer(asn1).getBytes(), 'binary'), passphrase: 'teste' };
}

export const HOMOLOGATION_BASE_URL = 'https://sefin.producaorestrita.nfse.gov.br/SefinNacional';
export function enableHomologation() {
  Object.assign(process.env, { NFSE_HOMOLOGATION_ENABLED: 'true', NFSE_CONTRACT_CONFIRMED: 'true', NFSE_SIGNATURE_PROFILE: 'RSA_SHA256', NFSE_SEFIN_HOMOLOGATION_URL: HOMOLOGATION_BASE_URL });
}

export type SefinRequest = { environment: NfseEnvironment; method: 'GET' | 'POST'; path: string; url: string; xml?: string; field?: string };
export type NationalCall = (request: SefinRequest) => Promise<{ status: number; body: Record<string, unknown> }>;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/**
 * Spec RLS 05, R13: emula o guard nas chamadas diretas dos testes. Cada método roda no contexto da empresa do 1º argumento
 * (companyId, convenção dos serviços fiscais). Métodos *InTx(tx, …) seguem o contexto da transação do chamador.
 */
function callerContext<T extends object>(target: T, userId: string): T {
  return new Proxy(target, {
    get(object, key, receiver) {
      const value = Reflect.get(object, key, receiver);
      if (typeof value !== 'function') return value;
      return (...args: unknown[]) => {
        if (typeof args[0] !== 'string' || !UUID.test(args[0])) return value.apply(object, args);
        // Um `asCompany(empresa, outroUsuário, …)` do teste vale: o guard monta o contexto do usuário que chama, não o do titular.
        const outer = currentContext();
        const caller = outer?.kind === 'user' && outer.companyIds.length === 1 && outer.companyIds[0] === args[0];
        return caller ? value.apply(object, args) : runWithContext(companyContext(args[0], userId), () => value.apply(object, args));
      };
    },
  }) as T; // o proxy preserva o contrato do serviço (só acrescenta o contexto); InContext quebraria quem passa o serviço a outro construtor
}

/** Chamada direta de caminho de worker (processor, events, apply): contexto de job da empresa, como o nfse-worker dá (R25). */
export const inJob = <T>(companyId: string, fn: () => PromiseLike<T>) => asCompany(companyId, null, fn);

/** Real preview/issuance services over the test database; certificate and government endpoint are stubbed. */
export function fiscalServices(db: TestDb, world: World, call: NationalCall = async () => { throw new Error('sem chamada fiscal neste teste'); }, hooks: { beforeSigning?: () => Promise<void> } = {}) {
  enableHomologation();
  // Spec RLS 05, R13: os serviços rodam como gestaonf_app. `admin` fica só para preparo e asserção dos testes.
  const database = appDatabaseOf(db);
  const admin = adminContextDatabaseOf(db);
  const workerDatabase = database;
  const certificates = { withSigningCredential: async (_companyId: string, use: (credential: { certificateId: string; key: string; cert: string; pfx: Buffer; passphrase: string }) => Promise<unknown>) => {
    await hooks.beforeSigning?.(); // permite simular um descarte entre o claim da DPS e a assinatura
    return use({ certificateId: world.certificateId, ...testCredential(), pfx: Buffer.alloc(0), passphrase: '' });
  } };
  const national = new NationalNfseClient();
  Object.assign(national, { call: async (environment: NfseEnvironment, method: 'GET' | 'POST', path: string, _credential: unknown, xml?: string, field?: string) =>
    call({ environment, method, path, url: `${national.configuration(environment)}${path}`, xml, field }) });
  const rawPreviews = new NfsePreviewService(database, certificates as never);
  const rawIssuance = new NfseIssuanceService(database, rawPreviews);
  const rawActions = new NfseDocumentActionsService(database, rawPreviews);
  const rawReadiness = new NfseReadinessService(database, certificates as never, national);
  // events e processor ficam sem proxy: o worker dá o contexto (`inJob` nas chamadas diretas), e envolvê-los mascararia a R25.
  const events = new NfseEventProcessorService(workerDatabase, certificates as never, national);
  const processor = new NfseProcessorService(workerDatabase, certificates as never, national, {} as never);
  return { database, admin, workerDatabase, certificates, national, previews: callerContext(rawPreviews, world.owner), issuance: callerContext(rawIssuance, world.owner),
    actions: callerContext(rawActions, world.owner), events, processor, readiness: callerContext(rawReadiness, world.owner) };
}

/**
 * Simula uma venda com vários serviços emitida antes da trava MULTIPLE_SERVICES_UNSUPPORTED: a prévia deixa de trazer só esse erro.
 * Serve aos testes de vendas com mais de uma nota (worker, cancelamento, envio de XML), caminho que continua existindo para notas antigas.
 */
export function allowLegacyMultipleServices(previews: NfsePreviewService) {
  const build = previews.build.bind(previews);
  previews.build = async (...args: Parameters<NfsePreviewService['build']>) => {
    const snapshot = await build(...args);
    snapshot.issues = snapshot.issues.filter(issue => issue.code !== 'MULTIPLE_SERVICES_UNSUPPORTED');
    return snapshot;
  };
}

export async function previewAndEmit(services: ReturnType<typeof fiscalServices>, world: World, saleId: string) {
  const preview = await services.previews.create(world.company, world.owner, saleId, randomUUID(), {});
  return services.issuance.emit(world.company, world.owner, saleId, preview.id, randomUUID());
}

/** What the national environment returns after registering a cancellation: an evento that wraps our signed request. */
export async function governmentEventResponse(requestXml: string, sequence = 1) {
  const { gzipSync } = await import('node:zlib');
  const { signXml } = await import('../src/fiscal/nfse-contract.js');
  const key = /Id="PRE(\d{50})101101"/.exec(requestXml)![1];
  const pedido = requestXml.replace(/^<\?xml[^>]*\?>/, '');
  const credential = testCredential();
  const unsigned = `<?xml version="1.0" encoding="UTF-8"?><evento xmlns="http://www.sped.fazenda.gov.br/nfse" versao="1.01"><infEvento Id="EVT${key}101101${String(sequence).padStart(3, '0')}"><verAplic>ADN-1.0</verAplic><ambGer>2</ambGer><nSeqEvento>${sequence}</nSeqEvento><dhProc>${new Date().toISOString().replace(/\.\d{3}Z$/, '+00:00')}</dhProc><nDFSe>1</nDFSe>${pedido}</infEvento></evento>`;
  const signed = signXml(unsigned, 'infEvento', credential.key, credential.cert, 'RSA_SHA256');
  return { status: 200, body: { eventoXmlGZipB64: gzipSync(Buffer.from(signed, 'utf8')).toString('base64') } };
}

/**
 * What the national environment returns for an accepted DPS: an official NFSe that embeds the signed DPS.
 * Valid against NFSe_v1.01.xsd. `substitutedKey` replaces the key referenced by <subst> to simulate a mismatching answer.
 */
export async function officialNfseResponse(signedDpsXml: string, opts: { substitutedKey?: string; unknownField?: boolean; tpAmb?: '1' | '2'; foreignSignature?: boolean } = {}) {
  const { gzipSync } = await import('node:zlib');
  const { signXml } = await import('../src/fiscal/nfse-contract.js');
  const id = /Id="DPS(\d{7})2([0-9A-Z]{14})(\d{5})(\d{15})"/.exec(signedDpsXml)!;
  const [, city, cnpj, , digits] = id;
  const n = Number(digits);
  const key = `${city}22${cnpj}${String(n).padStart(27, '0')}`;
  let dps = signedDpsXml.replace(/^<\?xml[^>]*\?>/, '');
  if (opts.tpAmb) dps = dps.replace(/<tpAmb>[12]<\/tpAmb>/, `<tpAmb>${opts.tpAmb}</tpAmb>`);
  // Nota emitida por outro sistema para a mesma identidade de DPS: outra assinatura na DPS embutida.
  if (opts.foreignSignature) dps = dps.replace(/<((?:\w+:)?SignatureValue)>[^<]*<\/\1>/, '<$1>T3V0cmEgYXNzaW5hdHVyYQ==</$1>');
  if (opts.substitutedKey) dps = dps.replace(/<chSubstda>\d{50}<\/chSubstda>/, `<chSubstda>${opts.substitutedKey}</chSubstda>`);
  const gross = /<vServ>([\d.]+)<\/vServ>/.exec(dps)![1];
  const unsigned = `<?xml version="1.0" encoding="UTF-8"?><NFSe xmlns="http://www.sped.fazenda.gov.br/nfse" versao="1.01"><infNFSe Id="NFS${key}"><xLocEmi>Rio de Janeiro</xLocEmi><xLocPrestacao>Rio de Janeiro</xLocPrestacao><nNFSe>${n}</nNFSe><xTribNac>Servico</xTribNac><verAplic>ADN-1.0</verAplic><ambGer>2</ambGer><tpEmis>1</tpEmis><cStat>100</cStat><dhProc>${new Date().toISOString().replace(/\.\d{3}Z$/, '+00:00')}</dhProc><nDFSe>${n}</nDFSe><emit><CNPJ>${cnpj}</CNPJ><xNome>Empresa Teste LTDA</xNome><enderNac><xLgr>Rua A</xLgr><nro>1</nro><xBairro>Centro</xBairro><cMun>${city}</cMun><UF>RJ</UF><CEP>20000000</CEP></enderNac></emit><valores><vLiq>${gross}</vLiq></valores>${dps}${opts.unknownField ? '<campoNovo>valor</campoNovo>' : ''}</infNFSe></NFSe>`;
  const credential = testCredential();
  const signed = signXml(unsigned, 'infNFSe', credential.key, credential.cert, 'RSA_SHA256');
  return { status: 200, body: { nfseXmlGZipB64: gzipSync(Buffer.from(signed, 'utf8')).toString('base64'), chaveAcesso: key } };
}

/** Emits the sale through the real services and lets the real processor authorize it against the simulated government. */
export async function emitAndAuthorize(services: ReturnType<typeof fiscalServices>, world: World, saleId: string) {
  const emission = await previewAndEmit(services, world, saleId);
  const [dps] = (await services.admin.db.select().from(s.nfseDps).where(eq(s.nfseDps.emissionId, emission.id)));
  const outcome = await inJob(world.company, () => services.processor.process(world.company, dps.id));
  const [document] = await services.admin.db.select().from(s.nfseDocuments).where(eq(s.nfseDocuments.dpsId, dps.id));
  return { emission, dps, document, outcome };
}

/** Pacote XSD alternativo (tests/fixtures/xsd-alt), relativo a src/fiscal/contracts. Só os testes apontam um ambiente para fora de contracts/. */
export const ALT_SCHEMA_DIR = '../../../tests/fixtures/xsd-alt';
export const TEST_PRODUCTION_HOST = 'sefin.nfse.gov.br';
export const PRODUCTION_BASE_URL = `https://${TEST_PRODUCTION_HOST}/SefinNacional`;
const registeredProduction = { ...NFSE_ENVIRONMENTS.PRODUCTION };
const FISCAL_ENV_KEYS = ['NFSE_HOMOLOGATION_ENABLED', 'NFSE_SEFIN_HOMOLOGATION_URL', 'NFSE_PRODUCTION_ENABLED', 'NFSE_SEFIN_PRODUCTION_URL', 'NFSE_CONTRACT_CONFIRMED', 'NFSE_SIGNATURE_PROFILE', 'NFSE_IBSCBS_HOMOLOGATION_ENABLED', 'NFSE_IBSCBS_PRODUCTION_ENABLED'] as const;
/** Guarda as variáveis fiscais e devolve a função que as restaura. */
export function preserveFiscalEnv() {
  const saved = Object.fromEntries(FISCAL_ENV_KEYS.map(key => [key, process.env[key]]));
  return () => { for (const key of FISCAL_ENV_KEYS) { if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key]; } };
}
/** Nota real habilitada para teste com o registro real de produção (pacote e leiaute, D16) e as variáveis do ambiente. */
export function enableProduction() {
  restoreProduction();
  Object.assign(process.env, { NFSE_PRODUCTION_ENABLED: 'true', NFSE_SEFIN_PRODUCTION_URL: PRODUCTION_BASE_URL });
}
/** Produção sem pacote registrado, como antes da ativação, independentemente do conteúdo real do registro. */
export function withoutProductionPackage() {
  Object.assign(NFSE_ENVIRONMENTS.PRODUCTION, { contractId: null, schemaDir: null, allowedHost: null });
}
export function restoreProduction() { Object.assign(NFSE_ENVIRONMENTS.PRODUCTION, registeredProduction); }

/** Governo simulado: autoriza a DPS e registra o evento; qualquer outra chamada falha o teste. Registra cada requisição em `calls`. */
export function sefinStub(calls: SefinRequest[], nfse: (xml: string) => ReturnType<typeof officialNfseResponse> = xml => officialNfseResponse(xml)): NationalCall {
  return async request => {
    calls.push(request);
    if (request.method === 'POST' && request.path === '/nfse') return nfse(request.xml!);
    if (request.method === 'POST' && request.path.endsWith('/eventos')) return governmentEventResponse(request.xml!);
    throw new Error(`Chamada fiscal inesperada: ${request.method} ${request.path}`);
  };
}

/** SEFIN que responde E0014 (ou some no envio) e depois, na consulta, devolve a nota registrada para a identidade da DPS. */
export function lookupStub(calls: SefinRequest[], opts: { send: 'E0014' | 'TIMEOUT'; foreign: boolean }): NationalCall {
  let signed = '';
  return async request => {
    calls.push(request);
    if (request.method === 'POST' && request.path === '/nfse') {
      signed = request.xml!;
      if (opts.send === 'TIMEOUT') throw new NationalTransportError('A comunicação fiscal excedeu o prazo. O resultado será consultado.', 'UNCERTAIN', false);
      return { status: 400, body: { erros: [{ codigo: 'E0014', descricao: 'Conjunto de dados informados na DPS já existe para uma NFS-e emitida.' }] } };
    }
    const official = await officialNfseResponse(signed, { foreignSignature: opts.foreign });
    if (request.method === 'GET' && request.path.startsWith('/dps/')) return { status: 200, body: { chaveAcesso: official.body.chaveAcesso } };
    if (request.method === 'GET' && request.path.startsWith('/nfse/')) return official;
    throw new Error(`Chamada fiscal inesperada: ${request.method} ${request.path}`);
  };
}

/** Liga ou desliga uma chave de `company_settings` sem passar pela API (Spec Configurações). */
export async function setCompanySetting(db: TestDb, companyId: string, values: Partial<{ cancelSaleOnNfseCancel: boolean; accountantXmlAutoSend: boolean; crmStatusAutomation: boolean }>) {
  await db.insert(s.companySettings).values({ companyId, ...values }).onConflictDoUpdate({ target: s.companySettings.companyId, set: values });
}

/** Pede o cancelamento com o retrato informado e processa o evento contra a SEFIN simulada. */
export async function cancelNote(services: ReturnType<typeof fiscalServices>, world: World, documentId: string, cancelSale: boolean, userId = world.owner) {
  const event = await asCompany(world.company, userId, () => services.actions.requestCancellation(world.company, userId, documentId, randomUUID(), { reasonCode: '1', reasonText: 'Erro de digitação no valor', cancelSale }));
  const outcome = await inJob(world.company, () => services.events.process(world.company, event.id));
  if (outcome !== 'DONE') throw new Error(`Evento de cancelamento não registrado: ${outcome}`);
  return event;
}

/** Worker de NFS-e como em produção: processamento como gestaonf_app, no contexto que o próprio worker dá (Spec RLS 01, R25; Spec RLS 05, R1 a R3). */
export function nfseWorkerOf(db: TestDb, services: { processor: NfseProcessorService; events: NfseEventProcessorService }, cancellation: SaleNfseCancellationService) {
  const system = new SystemDatabaseService(roleClientsOf(db).systemClient);
  return new NfseWorkerService(appDatabaseOf(db), services.processor, services.events, cancellation, new NfseOutbox(system), new NfseAlertCandidates(system));
}

export function paymentsService(db: TestDb) {
  const files = { syncSaleInTx: async () => undefined };
  const fiscal = { resolveTax: async () => null };
  // O SalesService de dentro fica sem proxy, como na injeção de produção.
  return withActorContext(new SalesPaymentsService(appDatabaseOf(db), new SalesService(appDatabaseOf(db), files as never, fiscal as never)));
}
/** Só o nfse-worker chama `apply` em produção: gestaonf_app, no contexto de job da empresa da linha (Spec RLS 01, R25). Chamada direta do teste dá o contexto com `asCompany(companyId, null, ...)`. */
export function saleCancellationService(db: TestDb) {
  const worker = appDatabaseOf(db);
  const sales = new SalesService(worker, { syncSaleInTx: async () => undefined } as never, { resolveTax: async () => null } as never);
  return new SaleNfseCancellationService(worker, sales, new SalesPaymentsService(worker, sales));
}

/** Segura a trava fiscal da empresa noutra conexão, como uma emissão do site no meio da transação (Spec Nero NFS-e D23). */
export async function holdCompanyLock(db: TestDb, companyId: string) {
  let open!: () => void;
  const gate = new Promise<void>((resolve) => { open = resolve; });
  let ready!: () => void;
  const locked = new Promise<void>((resolve) => { ready = resolve; });
  const done = db.transaction(async (tx) => { await lockCompanyForFiscalWork(tx as never, companyId); ready(); await gate; });
  await locked;
  return { release: async () => { open(); await done; } };
}

/** Espera alguma conexão deste banco ficar parada numa trava. Condição consultada no banco, com limite de 2 s; não é espera cega. */
export async function waitForLockWait(db: TestDb) {
  for (let attempt = 0; attempt < 100; attempt++) {
    const rows = await db.execute<{ n: number }>(sql`select count(*)::int as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`);
    if (rows[0].n > 0) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error('Nenhuma transação ficou esperando a trava');
}

/** A venda não tem trava de linha de outra transação: FOR UPDATE NOWAIT passa (55P03 = ocupada). */
export async function saleRowIsFree(db: TestDb, saleId: string) {
  try {
    await db.transaction(async (tx) => { await tx.execute(sql`select id from sales where id = ${saleId} for update nowait`); });
    return true;
  } catch (error) {
    const code = (error as { code?: string }).code ?? (error as { cause?: { code?: string } }).cause?.code;
    if (code === '55P03') return false;
    throw error;
  }
}
