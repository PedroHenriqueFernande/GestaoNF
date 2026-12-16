import { Inject, Injectable, NotFoundException } from '@nestjs/common';
import { companies, nfseDocumentEvents, nfseDocuments, nfseDps, nfseEmissionRequests, sales } from '@gestaonf/database/schema';
import { and, asc, eq, inArray, isNull, sql } from 'drizzle-orm';
import { DatabaseService } from '../database/database.module.js';
import { denialOf, type PermissionPolicy } from '../permissions/actor.js';
import { resolveMemberships, runAsMember } from '../permissions/permission-resolver.js';
import { cancellationOutcome, emissionOutcome, latestSaleOutcomes } from './nfse-rejections.js';

export type NfseRejectionKind = 'EMISSION' | 'CANCELLATION';
export type NfseRejectionNotice = { kind: NfseRejectionKind; id: string; companyId: string; companyName: string; saleId: string; orderCode: string; documentNumber: string | null; message: string; createdAt: Date };

/** Teto de segurança por resposta; o modal mostra um por vez. */
const MAX_NOTICES_PER_FEED = 20;
const SALES_ACCESS: PermissionPolicy = { kind: 'all', keys: ['sales.access'] };

@Injectable()
export class NfseRejectionsService {
  constructor(@Inject(DatabaseService) private readonly database: DatabaseService) {}

  /** D15 e R10: vínculos em que o usuário acessa vendas. A rota não tem empresa; é daqui que saem as empresas do contexto (Spec RLS 05, R4). */
  private async salesMemberships(userId: string) {
    return (await resolveMemberships(this.database.db, userId, 'all')).filter(m => denialOf(m.actor, SALES_ACCESS) === null);
  }

  /** Recusas ainda atuais pedidas pelo usuário, nas empresas ativas em que ele acessa vendas; encerra o que não é mais aviso; `watch` = há pedido dele em andamento. */
  async pending(userId: string, now = new Date()): Promise<{ rejections: NfseRejectionNotice[]; watch: boolean }> {
    const memberships = await this.salesMemberships(userId);
    const companyIds = memberships.map(m => m.actor.companyId);
    if (!companyIds.length) return { rejections: [], watch: false };
    // R10: as leituras de NFS-e e de empresa rodam com essas empresas no contexto.
    return runAsMember(userId, memberships, () => this.pendingIn(userId, companyIds, now));
  }

  private async pendingIn(userId: string, companyIds: string[], now: Date): Promise<{ rejections: NfseRejectionNotice[]; watch: boolean }> {
    const db = this.database.db;
    const emissions = await db.select({ id: nfseEmissionRequests.id, companyId: nfseEmissionRequests.companyId, companyName: companies.tradeName, saleId: sales.id, orderCode: sales.orderCode, createdAt: nfseEmissionRequests.createdAt })
      .from(nfseEmissionRequests).innerJoin(sales, and(eq(sales.companyId, nfseEmissionRequests.companyId), eq(sales.id, nfseEmissionRequests.saleId))).innerJoin(companies, eq(companies.id, nfseEmissionRequests.companyId))
      .where(and(eq(nfseEmissionRequests.createdByUserId, userId), inArray(nfseEmissionRequests.companyId, companyIds), isNull(nfseEmissionRequests.noticeClosedAt)));
    const dps = emissions.length ? await db.select({ emissionId: nfseDps.emissionId, status: nfseDps.status, lastError: nfseDps.lastError }).from(nfseDps)
      .where(inArray(nfseDps.emissionId, emissions.map(e => e.id))).orderBy(asc(nfseDps.dpsNumber)) : [];
    const events = await db.select({ id: nfseDocumentEvents.id, companyId: nfseDocumentEvents.companyId, companyName: companies.tradeName, saleId: sales.id, orderCode: sales.orderCode, documentNumber: nfseDocuments.number, status: nfseDocumentEvents.status, lastError: nfseDocumentEvents.lastError, createdAt: nfseDocumentEvents.createdAt })
      .from(nfseDocumentEvents)
      .innerJoin(nfseDocuments, and(eq(nfseDocuments.companyId, nfseDocumentEvents.companyId), eq(nfseDocuments.id, nfseDocumentEvents.documentId)))
      .innerJoin(nfseDps, and(eq(nfseDps.companyId, nfseDocuments.companyId), eq(nfseDps.id, nfseDocuments.dpsId)))
      .innerJoin(sales, and(eq(sales.companyId, nfseDps.companyId), eq(sales.id, nfseDps.sourceSaleId))).innerJoin(companies, eq(companies.id, nfseDocumentEvents.companyId))
      .where(and(eq(nfseDocumentEvents.createdByUserId, userId), inArray(nfseDocumentEvents.companyId, companyIds), isNull(nfseDocumentEvents.noticeClosedAt)));
    const candidates: NfseRejectionNotice[] = [];
    const settled = { emissions: [] as string[], events: [] as string[] };
    let watch = false;
    for (const e of emissions) {
      const outcome = emissionOutcome(dps.filter(d => d.emissionId === e.id));
      if (!outcome.final) watch = true;
      else if (!outcome.rejected) settled.emissions.push(e.id);
      else candidates.push({ kind: 'EMISSION', ...e, documentNumber: null, message: outcome.message! });
    }
    for (const e of events) {
      const outcome = cancellationOutcome(e.status, e.lastError);
      if (!outcome.final) watch = true;
      else if (!outcome.rejected) settled.events.push(e.id);
      else candidates.push({ kind: 'CANCELLATION', id: e.id, companyId: e.companyId, companyName: e.companyName, saleId: e.saleId, orderCode: e.orderCode, documentNumber: e.documentNumber, message: outcome.message!, createdAt: e.createdAt });
    }
    // D15: só a recusa que ainda é o desfecho final mais recente da venda; a superada nunca volta a ser atual.
    const latest = await latestSaleOutcomes(db, companyIds, [...new Set(candidates.map(c => c.saleId))]);
    const rejections = candidates.filter(c => {
      const outcome = latest.get(c.saleId);
      const current = outcome?.kind === c.kind && outcome.id === c.id;
      if (!current) (c.kind === 'EMISSION' ? settled.emissions : settled.events).push(c.id);
      return current;
    });
    await this.close(userId, settled, now);
    return { rejections: rejections.sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime()).slice(0, MAX_NOTICES_PER_FEED), watch };
  }

  /** Idempotente; só o autor, só nas empresas em que ele acessa vendas (R4) e só recusa com desfecho final. Fora disso: 404, sem revelar o recurso. */
  async acknowledge(userId: string, kind: NfseRejectionKind, id: string) {
    const memberships = await this.salesMemberships(userId);
    if (!memberships.length) throw new NotFoundException('Aviso não encontrado.');
    const companyIds = memberships.map(m => m.actor.companyId);
    await runAsMember(userId, memberships, () => this.acknowledgeIn(userId, companyIds, kind, id));
  }

  private async acknowledgeIn(userId: string, companyIds: string[], kind: NfseRejectionKind, id: string) {
    const db = this.database.db;
    const notFound = () => new NotFoundException('Aviso não encontrado.');
    if (kind === 'EMISSION') {
      const mine = and(eq(nfseEmissionRequests.id, id), eq(nfseEmissionRequests.createdByUserId, userId), inArray(nfseEmissionRequests.companyId, companyIds));
      const [owned] = await db.select({ id: nfseEmissionRequests.id }).from(nfseEmissionRequests).where(mine).limit(1);
      const dps = owned ? await db.select({ status: nfseDps.status, lastError: nfseDps.lastError }).from(nfseDps).where(eq(nfseDps.emissionId, id)) : [];
      if (!emissionOutcome(dps).rejected) throw notFound();
      await db.update(nfseEmissionRequests).set({ noticeClosedAt: sql`coalesce(${nfseEmissionRequests.noticeClosedAt}, now())` }).where(mine);
      return;
    }
    const mine = and(eq(nfseDocumentEvents.id, id), eq(nfseDocumentEvents.createdByUserId, userId), inArray(nfseDocumentEvents.companyId, companyIds));
    const [event] = await db.select({ status: nfseDocumentEvents.status, lastError: nfseDocumentEvents.lastError }).from(nfseDocumentEvents).where(mine).limit(1);
    if (!event || !cancellationOutcome(event.status, event.lastError).rejected) throw notFound();
    await db.update(nfseDocumentEvents).set({ noticeClosedAt: sql`coalesce(${nfseDocumentEvents.noticeClosedAt}, now())` }).where(mine);
  }

  /** Encerramento idempotente (seguro entre abas): só do autor e só o que ainda está aberto. */
  private async close(userId: string, settled: { emissions: string[]; events: string[] }, now: Date) {
    const db = this.database.db;
    if (settled.emissions.length) await db.update(nfseEmissionRequests).set({ noticeClosedAt: now })
      .where(and(inArray(nfseEmissionRequests.id, settled.emissions), eq(nfseEmissionRequests.createdByUserId, userId), isNull(nfseEmissionRequests.noticeClosedAt)));
    if (settled.events.length) await db.update(nfseDocumentEvents).set({ noticeClosedAt: now })
      .where(and(inArray(nfseDocumentEvents.id, settled.events), eq(nfseDocumentEvents.createdByUserId, userId), isNull(nfseDocumentEvents.noticeClosedAt)));
  }
}
