import { ConflictException, Inject, Injectable, NotFoundException, ServiceUnavailableException, UnprocessableEntityException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { integrationOutbox, nfseDocumentEvents, nfseDocuments, nfseDps, nfseEmissionRequests, nfseEvents, nfsePreviews, nfseSeries, saleItems, sales } from '@gestaonf/database/schema';
import { and, asc, desc, eq, inArray, sql } from 'drizzle-orm';
import { saleFiscalState, type SaleFiscalState } from './sale-fiscal-state.js';
import { DatabaseService } from '../database/database.module.js';
import { derivedKey } from '../common/derived-key.js';
import { NfsePreviewService, snapshotHash } from './nfse-preview.service.js';
import { dpsIdentifier, hash } from './nfse-contract.js';
import type { NfsePreview, NfseSnapshot } from './nfse.types.js';
import { assertCompanyUnlocked, companyHasPendingFiscalWork, companyLockedError, lockCompanyForFiscalWork } from './company-fiscal-lock.js';
import { NFSE_ENVIRONMENTS, asNfseEnvironment, environmentConfig, type NfseEnvironment } from './nfse-environments.js';
import { NFSE_MESSAGES } from './nfse-messages.js';
import { emissionStatus, saleFiscalNotice } from './nfse-rejections.js';
import { requireMembershipPermission, requireMembershipPolicy } from '../permissions/permission-resolver.js';

type Tx = Parameters<Parameters<DatabaseService['db']['transaction']>[0]>[0];
type Db = DatabaseService['db'] | Tx;
type ReserveInput = { companyId: string; userId: string; saleId: string; key: string; requestHash: string; preview: NfsePreview; environment: NfseEnvironment; current: NfseSnapshot };
/** Resultado da emissão feita na transação do chamador (Nero). */
export type InTxEmission = { emissionId: string; preview: NfsePreview; environment: NfseEnvironment; kind: 'ISSUE' | 'SUBSTITUTION'; substitutesDocumentId: string | null };

/** Rejects an emission that would duplicate work already in flight or already authorized. */
function assertCanEmit(state: SaleFiscalState, groups: Array<{ items: Array<{ id: string }> }>) {
  if (state.inProgress) throw new ConflictException({ code: 'NFSE_IN_PROGRESS', message: 'Há uma solicitação fiscal em andamento para esta venda. Consulte o resultado antes de emitir novamente.' });
  if (!state.substitution && groups.some(group => group.items.some(item => state.coveredItemIds.has(item.id)))) throw new ConflictException({ code: 'NFSE_ALREADY_AUTHORIZED', message: 'Estes serviços já possuem NFS-e autorizada. Para corrigir a nota, cancele ou substitua a nota emitida.' });
}

/** Checagens da emissão sobre uma prévia já obtida (D12): prazo de 5 minutos, pendências e ambiente disponível. Devolve o ambiente. */
export function assertPreviewEmittable(preview: NfsePreview): NfseEnvironment {
  if (Date.now() - Date.parse(preview.generatedAt) > 5 * 60000) throw new ConflictException('A prévia expirou. Atualize os dados antes de emitir.');
  if (!preview.canEmit) throw new UnprocessableEntityException({ code: 'NFSE_NOT_READY', message: [...preview.issues, ...preview.emissionIssues].filter(i => i.severity === 'ERROR').map(i => i.message).join('\n'), issues: [...preview.issues, ...preview.emissionIssues] });
  // canEmit acima garante série selecionada, logo ambiente preenchido.
  const environment = asNfseEnvironment(preview.environment);
  if (!environmentConfig(environment).available) throw new ServiceUnavailableException(environment === 'PRODUCTION' ? { code: 'PRODUCTION_UNAVAILABLE', message: NFSE_MESSAGES.PRODUCTION_UNAVAILABLE } : 'Configure o endereço oficial da SEFIN de homologação no servidor.');
  return environment;
}

@Injectable()
export class NfseIssuanceService {
  constructor(@Inject(DatabaseService) private readonly database: DatabaseService, @Inject(NfsePreviewService) private readonly previews: NfsePreviewService) {}

  async emit(companyId: string, userId: string, saleId: string, previewId: string, key: string) {
    await requireMembershipPolicy(this.database.db, userId, companyId, { kind: 'any', keys: ['sales.nfse_issue', 'sales.nfse_edit'] }, 'POST /sales/:saleId/nfse/emissions', 'write');
    const requestHash = hash(JSON.stringify({ saleId, previewId }));
    const [previous] = await this.database.db.select().from(nfseEmissionRequests).where(and(eq(nfseEmissionRequests.companyId, companyId), eq(nfseEmissionRequests.requestKey, key))).limit(1);
    if (previous) {
      if (previous.requestHash !== requestHash) throw new ConflictException('Esta chave de emissão foi usada com outros dados.');
      return this.get(companyId, previous.id);
    }
    const preview = await this.previews.get(companyId, previewId);
    if (preview.saleId !== saleId) throw new NotFoundException('Prévia não encontrada para esta venda.');
    // Emissão que substitui exige "Corrigir NFS-e"; a normal, "Emitir NFS-e" (D7).
    await requireMembershipPermission(this.database.db, userId, companyId, preview.substitution ? 'sales.nfse_edit' : 'sales.nfse_issue', 'POST /sales/:saleId/nfse/emissions', 'write');
    assertCanEmit(await saleFiscalState(this.database.db, companyId, saleId), preview.groups);
    // Indicativo, antes do trabalho caro; quem decide é a checagem dentro da transação abaixo.
    await assertCompanyUnlocked(this.database.db, companyId);
    const environment = assertPreviewEmittable(preview);
    const current = await this.previews.build(companyId, saleId, { ...preview.input, expectedSaleVersion: preview.saleVersion });
    if (snapshotHash(current) !== preview.hash || current.issues.some(i => i.severity === 'ERROR')) throw new ConflictException('Os dados fiscais ou a série mudaram. Gere outra prévia.');
    const id = await this.database.db.transaction(tx => this.reserveInTx(tx, { companyId, userId, saleId, key, requestHash, preview, environment, current }));
    return this.get(companyId, id);
  }

  /**
   * Reserva a emissão: trava empresa, venda e série (nessa ordem), confere a prévia contra o estado travado e grava solicitação, DPS e
   * outbox `nfse.process`. Corpo da transação do `emit` do site, também usado pelo Nero dentro da transação do lote (D12).
   */
  async reserveInTx(tx: Tx, input: ReserveInput): Promise<string> {
    const { companyId, userId, saleId, key, requestHash, preview, environment, current } = input;
    // D8: trava exclusiva da empresa. Serializa as emissões da empresa; quem chega depois enxerga a pendência criada pela primeira.
    // Ordem dos locks: empresa → venda → série. Nenhum HTTP ou assinatura roda nesta transação.
    await lockCompanyForFiscalWork(tx, companyId);
    const [sameKey] = await tx.select().from(nfseEmissionRequests).where(and(eq(nfseEmissionRequests.companyId, companyId), eq(nfseEmissionRequests.requestKey, key))).limit(1);
    if (sameKey) {
      if (sameKey.requestHash !== requestHash) throw new ConflictException('Chave idempotente incompatível.');
      return sameKey.id;
    }
    if (await companyHasPendingFiscalWork(tx, companyId)) throw companyLockedError();
    const [sale] = await tx.select().from(sales).where(and(eq(sales.companyId, companyId), eq(sales.id, saleId))).for('update').limit(1);
    if (!sale || sale.version !== preview.saleVersion || sale.status !== 'CONFIRMED') throw new ConflictException('A venda mudou. Gere outra prévia.');
    const fiscal = await saleFiscalState(tx, companyId, saleId);
    assertCanEmit(fiscal, preview.groups);
    const [latest] = await tx.select({ id: nfseEmissionRequests.id }).from(nfseEmissionRequests).where(and(eq(nfseEmissionRequests.companyId, companyId), eq(nfseEmissionRequests.saleId, saleId))).orderBy(desc(nfseEmissionRequests.createdAt)).limit(1);
    // The substitution recorded in the confirmed preview must still be the open one.
    if ((preview.substitution?.documentId ?? null) !== (fiscal.substitution?.documentId ?? null)) throw new ConflictException('A situação da substituição mudou. Gere outra prévia.');
    const [series] = await tx.select().from(nfseSeries).where(and(eq(nfseSeries.companyId, companyId), eq(nfseSeries.id, preview.series!.id))).for('update').limit(1);
    if (!series || series.environment !== environment || series.status !== 'ACTIVE' || series.version !== preview.series!.version || series.nextNumber.toString() !== preview.series!.nextNumber || series.issuerTaxIdSnapshot !== preview.issuer.taxId) throw new ConflictException('A série mudou. Gere outra prévia.');
    // Lock and compare all mutable sources with the saved snapshot before accepting it.
    const verified = await this.previews.build(companyId, saleId, preview.input, tx);
    if (snapshotHash(verified) !== preview.hash) throw new ConflictException('Os cadastros mudaram. Gere outra prévia.');
    const end = series.nextNumber + BigInt(preview.groups.length);
    if (end > 1000000000000000n) throw new ConflictException('A numeração da série está esgotada.');
    const [request] = await tx.insert(nfseEmissionRequests).values({ companyId, saleId, previewId: preview.id, environment, requestKey: key, requestHash, createdByUserId: userId, kind: fiscal.substitution ? 'SUBSTITUTION' : 'ISSUE', previousEmissionId: latest?.id ?? null, substitutesDocumentId: fiscal.substitution?.documentId ?? null }).returning({ id: nfseEmissionRequests.id });
    for (const [index, group] of preview.groups.entries()) {
      const number = series.nextNumber + BigInt(index);
      const [dps] = await tx.insert(nfseDps).values({ companyId, seriesId: series.id, environment, issuerTaxIdSnapshot: series.issuerTaxIdSnapshot, municipalityIbgeCode: series.municipalityIbgeCode, seriesNumber: series.seriesNumber, dpsNumber: number, sourceSaleId: saleId, emissionId: request.id, groupKey: group.key,
        identifier: dpsIdentifier(series.municipalityIbgeCode, series.issuerTaxIdSnapshot, series.seriesNumber, number.toString()), snapshot: current as unknown as Record<string, unknown>, requestKey: randomUUID(), requestHash: preview.hash, createdByUserId: userId }).returning({ id: nfseDps.id });
      await tx.insert(integrationOutbox).values({ topic: 'nfse.process', aggregateId: dps.id, payload: { companyId, dpsId: dps.id } });
      await tx.insert(nfseEvents).values({ companyId, emissionId: request.id, dpsId: dps.id, actorUserId: userId, action: 'RESERVED', message: `DPS ${series.seriesNumber}/${number} reservada em ${NFSE_ENVIRONMENTS[environment].label}.` });
    }
    await tx.update(nfseSeries).set({ nextNumber: end, version: series.version + 1, updatedAt: new Date() }).where(eq(nfseSeries.id, series.id));
    return request.id;
  }

  /**
   * Emissão dentro da transação do chamador (Nero, D12): prévia com input vazio (RN4) gravada na mesma transação, as checagens do
   * site e a reserva. A chave da prévia deriva da chave da emissão. A ação do Nero é travada e executada uma vez; um rollback
   * (RETRYABLE) desfaz prévia e reserva juntas, e a nova tentativa usa as mesmas chaves.
   */
  async emitInTx(tx: Tx, companyId: string, userId: string, saleId: string, key: string): Promise<InTxEmission> {
    // D23: empresa primeiro, antes da prévia (cuja FK trava a venda) e dos cadastros lidos no build; mesma ordem do site.
    await lockCompanyForFiscalWork(tx, companyId);
    const preview = await this.previews.createInTx(tx, companyId, userId, saleId, derivedKey(`${key}:preview`), {});
    // Emissão que substitui exige "Corrigir NFS-e"; a normal, "Emitir NFS-e" (D7 da emissão; RN3 do Nero).
    await requireMembershipPermission(tx, userId, companyId, preview.substitution ? 'sales.nfse_edit' : 'sales.nfse_issue', 'nero:emitir_nfse', 'write');
    assertCanEmit(await saleFiscalState(tx, companyId, saleId), preview.groups);
    const environment = assertPreviewEmittable(preview);
    const { id: _id, hash: _hash, stale: _stale, emissionIssues: _issues, canEmit: _canEmit, ...current } = preview;
    const requestHash = hash(JSON.stringify({ saleId, previewId: preview.id }));
    const emissionId = await this.reserveInTx(tx, { companyId, userId, saleId, key, requestHash, preview, environment, current });
    return { emissionId, preview, environment, kind: preview.substitution ? 'SUBSTITUTION' : 'ISSUE', substitutesDocumentId: preview.substitution?.documentId ?? null };
  }

  async get(companyId: string, id: string) {
    const [request] = await this.database.db.select({ id: nfseEmissionRequests.id, saleId: nfseEmissionRequests.saleId, environment: nfseEmissionRequests.environment, createdAt: nfseEmissionRequests.createdAt, kind: nfseEmissionRequests.kind, previousEmissionId: nfseEmissionRequests.previousEmissionId, substitutesDocumentId: nfseEmissionRequests.substitutesDocumentId }).from(nfseEmissionRequests).where(and(eq(nfseEmissionRequests.companyId, companyId), eq(nfseEmissionRequests.id, id))).limit(1);
    if (!request) throw new NotFoundException('Emissão não encontrada.');
    const rows = await this.database.db.select({ dps: { id: nfseDps.id, status: nfseDps.status, seriesNumber: nfseDps.seriesNumber, number: nfseDps.dpsNumber, lastError: nfseDps.lastError, nextActionAt: nfseDps.nextActionAt }, document: { id: nfseDocuments.id, number: nfseDocuments.number, accessKey: nfseDocuments.accessKey, authorizedAt: nfseDocuments.authorizedAt, status: nfseDocuments.status, cancelledAt: nfseDocuments.cancelledAt, substitutionReasonCode: nfseDocuments.substitutionReasonCode, substitutionReasonText: nfseDocuments.substitutionReasonText } }).from(nfseDps).leftJoin(nfseDocuments, and(eq(nfseDocuments.companyId, nfseDps.companyId), eq(nfseDocuments.dpsId, nfseDps.id))).where(and(eq(nfseDps.companyId, companyId), eq(nfseDps.emissionId, id))).orderBy(asc(nfseDps.dpsNumber));
    const states = rows.map(r => r.dps.status);
    const status = emissionStatus(states);
    const events = await this.database.db.select({ id: nfseEvents.id, action: nfseEvents.action, message: nfseEvents.message, createdAt: nfseEvents.createdAt }).from(nfseEvents).where(and(eq(nfseEvents.companyId, companyId), eq(nfseEvents.emissionId, id))).orderBy(desc(nfseEvents.createdAt)).limit(100);
    const documentIds = rows.flatMap(r => r.document?.id ? [r.document.id] : []);
    const cancellations = documentIds.length ? await this.database.db.select().from(nfseDocumentEvents).where(and(eq(nfseDocumentEvents.companyId, companyId), inArray(nfseDocumentEvents.documentId, documentIds))).orderBy(desc(nfseDocumentEvents.createdAt)) : [];
    const items = rows.map(r => {
      const { substitutionReasonCode, substitutionReasonText, ...document } = r.document ?? {} as Record<string, never>;
      const latest = r.document?.id ? cancellations.find(event => event.documentId === r.document!.id) : undefined;
      return { ...r.dps, number: r.dps.number.toString(), document: r.document?.id ? { ...document, substitution: substitutionReasonCode ? { reasonCode: substitutionReasonCode, reasonText: substitutionReasonText ?? null } : null,
        cancellation: latest ? { id: latest.id, status: latest.status, reasonCode: latest.reasonCode, reasonText: latest.reasonText, lastError: latest.lastError, createdAt: latest.createdAt } : null } : null };
    });
    return { ...request, status, items, events };
  }

  /** What the sale screen needs to decide which fiscal actions to offer. */
  async state(companyId: string, saleId: string) {
    const [sale] = await this.database.db.select({ id: sales.id }).from(sales).where(and(eq(sales.companyId, companyId), eq(sales.id, saleId))).limit(1);
    if (!sale) throw new NotFoundException('Venda não encontrada.');
    const fiscal = await saleFiscalState(this.database.db, companyId, saleId);
    const items = await this.database.db.select({ id: saleItems.id }).from(saleItems).where(and(eq(saleItems.companyId, companyId), eq(saleItems.saleId, saleId)));
    const uncovered = items.filter(item => !fiscal.coveredItemIds.has(item.id)).length;
    const single = fiscal.activeDocuments.length === 1 && uncovered === 0 && !fiscal.inProgress && !fiscal.substitution;
    return {
      inProgress: fiscal.inProgress, companyLocked: await companyHasPendingFiscalWork(this.database.db, companyId), fiscalNotice: await saleFiscalNotice(this.database.db, companyId, saleId), canEditSale: fiscal.canEditSale, canCancelSale: fiscal.canCancelSale, lockReason: fiscal.lockReason,
      uncoveredItems: uncovered, hasActiveDocuments: fiscal.activeDocuments.length > 0,
      emitMode: fiscal.inProgress ? null : fiscal.substitution ? 'SUBSTITUTION' as const : uncovered > 0 ? 'ISSUE' as const : null,
      substitution: fiscal.substitution ? { documentId: fiscal.substitution.documentId, number: fiscal.substitution.number, reasonCode: fiscal.substitution.reasonCode, reasonText: fiscal.substitution.reasonText } : null,
      activeDocuments: fiscal.activeDocuments.map(document => ({ id: document.id, number: document.number, canSubstitute: single, canCancel: !fiscal.inProgress })),
    };
  }

  async forSale(companyId: string, saleId: string) {
    const rows = await this.database.db.select({ id: nfseEmissionRequests.id }).from(nfseEmissionRequests).where(and(eq(nfseEmissionRequests.companyId, companyId), eq(nfseEmissionRequests.saleId, saleId))).orderBy(asc(nfseEmissionRequests.createdAt));
    return Promise.all(rows.map(r => this.get(companyId, r.id)));
  }

  async resume(companyId: string, userId: string, id: string) {
    await requireMembershipPolicy(this.database.db, userId, companyId, { kind: 'any', keys: ['sales.nfse_issue', 'sales.nfse_edit'] }, 'POST /fiscal/nfse/dps/:id/reconcile', 'read');
    const [dps] = await this.database.db.select().from(nfseDps).where(and(eq(nfseDps.companyId, companyId), eq(nfseDps.id, id))).limit(1);
    if (!dps?.emissionId) throw new NotFoundException('DPS não encontrada.');
    const [emission] = await this.database.db.select({ kind: nfseEmissionRequests.kind }).from(nfseEmissionRequests)
      .where(and(eq(nfseEmissionRequests.companyId, companyId), eq(nfseEmissionRequests.id, dps.emissionId))).limit(1);
    await requireMembershipPermission(this.database.db, userId, companyId, emission?.kind === 'SUBSTITUTION' ? 'sales.nfse_edit' : 'sales.nfse_issue', 'POST /fiscal/nfse/dps/:id/reconcile', 'read');
    if (['AUTHORIZED', 'REJECTED'].includes(dps.status)) throw new ConflictException('Esta DPS já tem resultado definitivo.');
    await this.database.db.insert(integrationOutbox).values({ topic: 'nfse.process', aggregateId: id, payload: { companyId, dpsId: id } });
    return this.get(companyId, dps.emissionId);
  }

  /** Notas autorizadas (vigentes) da venda, na ordem de autorização, com o XML oficial que alimenta o DANFSe. */
  async activeDocumentsForPdf(companyId: string, saleId: string) {
    const state = await saleFiscalState(this.database.db, companyId, saleId);
    if (!state.activeDocuments.length) throw new NotFoundException('Esta venda não tem NFS-e autorizada.');
    const [sale] = await this.database.db.select({ orderCode: sales.orderCode }).from(sales).where(and(eq(sales.companyId, companyId), eq(sales.id, saleId))).limit(1);
    if (!sale) throw new NotFoundException('Venda não encontrada.');
    const rows = await this.database.db.select({ officialXml: nfseDocuments.officialXml, status: nfseDocuments.status }).from(nfseDocuments)
      .where(and(eq(nfseDocuments.companyId, companyId), inArray(nfseDocuments.id, state.activeDocuments.map(document => document.id)))).orderBy(asc(nfseDocuments.authorizedAt));
    return { orderCode: sale.orderCode, documents: rows.map(row => ({ officialXml: row.officialXml, status: row.status as 'AUTHORIZED' })) };
  }

  async document(companyId: string, id: string) {
    const [document] = await this.database.db.select().from(nfseDocuments).where(and(eq(nfseDocuments.companyId, companyId), eq(nfseDocuments.id, id))).limit(1);
    if (!document) throw new NotFoundException('Documento não encontrado.');
    return document;
  }
}
