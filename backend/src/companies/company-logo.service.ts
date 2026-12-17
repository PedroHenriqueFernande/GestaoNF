import { BadRequestException, ConflictException, GoneException, HttpException, Inject, Injectable, Logger, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { companies, companyLogoFiles } from '@gestaonf/database/schema';
import { and, eq, gt, inArray, isNull, lte, or, sql } from 'drizzle-orm';
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { DatabaseService } from '../database/database.module.js';
import { COMPANY_LOGO_IMAGE, normalizeImage, type BeginImageUpload } from '../files/image-normalize.js';
import { CLEANUP_GRACE_MS, R2_PUT_TIMEOUT_MS } from '../files/files.config.js';
import { InvalidStoredContent, ObjectNotUploaded, R2StorageService } from '../files/r2-storage.service.js';
import { presentMembership, requireMembershipPermission, resolveMemberships, runAsMember } from '../permissions/permission-resolver.js';

export type LogoContext = { companyId: string; userId: string };
type LogoFile = typeof companyLogoFiles.$inferSelect;

/** Spec RLS 04, R5 e R6: um ator por arquivo (envio ou limpeza). Cobre leitura, normalização e duas gravações no R2. */
export const LOGO_LEASE_MS = 3 * R2_PUT_TIMEOUT_MS + CLEANUP_GRACE_MS;
export const logoLeaseFree = or(isNull(companyLogoFiles.leaseUntil), lte(companyLogoFiles.leaseUntil, sql`clock_timestamp()`))!;

const UPLOAD_TTL_MS = 600_000;
const READY_TTL_MS = 86_400_000;
const ACCESS_TTL_SECONDS = 120;
const PREVIEW_LOGO_TTL_SECONDS = 3600;
const PUBLIC_THUMBNAIL_LIMIT = 128 * 1024;
const PUBLIC_THUMBNAIL_TIMEOUT_MS = 2_000;
const DOCUMENT_LOGO_TIMEOUT_MS = 4_000;
const MAX_PENDING = 3;
const MAX_PER_MINUTE = 5;
const EXPIRED_READY = 'Foto pronta expirada. Selecione a imagem novamente.';
const EXPIRED_UPLOAD = 'Upload expirado ou encerrado. Selecione a imagem novamente.';

const publicFile = (f: LogoFile) => ({ id: f.id, status: f.status, mimeType: f.mimeType, width: f.width, height: f.height, sizeBytes: f.sizeBytes,
  thumbnail: f.thumbWidth ? { width: f.thumbWidth, height: f.thumbHeight, sizeBytes: f.thumbSizeBytes } : null });

export const publicLogoJoin = and(
  eq(companyLogoFiles.id, companies.logoId), eq(companyLogoFiles.companyId, companies.id),
  eq(companyLogoFiles.status, 'ACTIVE'), isNull(companyLogoFiles.objectDeletedAt),
  eq(companyLogoFiles.mimeType, 'image/webp'), sql`${companyLogoFiles.thumbSizeBytes} between 1 and ${PUBLIC_THUMBNAIL_LIMIT}`,
);

@Injectable()
export class CompanyLogoService {
  private readonly logger = new Logger(CompanyLogoService.name);
  constructor(@Inject(DatabaseService) private readonly database: DatabaseService, @Inject(R2StorageService) private readonly storage: R2StorageService) {}

  async begin(ctx: LogoContext, input: BeginImageUpload, key: string) {
    this.storage.requireClient();
    const hash = createHash('sha256').update(JSON.stringify(input)).digest('hex');
    const row = await this.database.db.transaction(async tx => {
      // Serializa reservas por empresa para os limites valerem sob concorrência.
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`company-logo:reserve:${ctx.companyId}`}, 0))`);
      await requireMembershipPermission(tx, ctx.userId, ctx.companyId, 'company.edit', 'POST /companies/current/logo/uploads', 'write');
      const [existing] = await tx.select().from(companyLogoFiles).where(and(eq(companyLogoFiles.companyId, ctx.companyId), eq(companyLogoFiles.createdByUserId, ctx.userId), eq(companyLogoFiles.requestKey, key))).limit(1);
      if (existing) { if (existing.requestHash !== hash) throw new ConflictException('Chave de upload já utilizada com outro arquivo'); return existing; }
      const [current] = await tx.select({ logoId: companies.logoId }).from(companies).where(eq(companies.id, ctx.companyId)).limit(1);
      const [limits] = await tx.select({
        pending: sql<number>`count(*) filter (where ${companyLogoFiles.id} is distinct from ${current?.logoId ?? null}::uuid and (${companyLogoFiles.stagingCleanedAt} is null or ${companyLogoFiles.objectDeletedAt} is null))`,
        recent: sql<number>`count(*) filter (where ${companyLogoFiles.createdAt} > now() - interval '1 minute')`,
      }).from(companyLogoFiles).where(eq(companyLogoFiles.companyId, ctx.companyId));
      if (Number(limits.pending) >= MAX_PENDING || Number(limits.recent) >= MAX_PER_MINUTE) throw new HttpException('Limite de envios de foto atingido. Aguarde alguns minutos.', 429);
      const id = randomUUID(), now = new Date(), base = `company-logos/${ctx.companyId}/${id}`;
      const [created] = await tx.insert(companyLogoFiles).values({ id, companyId: ctx.companyId, createdByUserId: ctx.userId, requestKey: key, requestHash: hash,
        inputMimeType: input.mimeType, expectedBytes: input.sizeBytes, bucket: this.storage.config!.bucket,
        stagingKey: `uploads/company-logos/${ctx.companyId}/${id}/${randomUUID()}`, objectKey: `${base}/logo.webp`, thumbObjectKey: `${base}/logo-128.webp`,
        status: 'PENDING', uploadExpiresAt: new Date(now.getTime() + UPLOAD_TTL_MS) }).returning();
      return created;
    });
    if (row.status === 'READY' && row.unattachedExpiresAt && row.unattachedExpiresAt <= new Date()) throw new GoneException(EXPIRED_READY);
    if (row.status === 'READY' || row.status === 'ACTIVE') return { file: { id: row.id, status: row.status }, upload: null };
    if (row.status !== 'PENDING' || row.uploadExpiresAt <= new Date()) throw new GoneException(EXPIRED_UPLOAD);
    try {
      const seconds = Math.max(1, Math.floor((row.uploadExpiresAt.getTime() - Date.now()) / 1000));
      const url = await this.storage.signUpload(row.bucket, row.stagingKey, row.inputMimeType, row.expectedBytes, seconds);
      return { file: { id: row.id, status: row.status }, upload: { url, method: 'PUT' as const, headers: { 'Content-Type': row.inputMimeType, 'Cache-Control': 'private, no-store' }, expiresAt: row.uploadExpiresAt.toISOString() } };
    } catch (error) { this.unavailable('company_logo_sign_upload', { ...ctx, fileId: row.id }, error); }
  }

  async complete(ctx: LogoContext, id: string) {
    this.storage.requireClient();
    await requireMembershipPermission(this.database.db, ctx.userId, ctx.companyId, 'company.edit', 'POST /companies/current/logo/uploads/:id/complete', 'write');
    const claim = await this.acquireLease(ctx, id);
    if ('done' in claim) return claim.done;
    const { row, token, deadline } = claim;
    const owned = and(eq(companyLogoFiles.id, row.id), eq(companyLogoFiles.leaseToken, token))!;
    const release = () => this.database.db.update(companyLogoFiles).set({ leaseToken: null, leaseUntil: null }).where(owned);

    let main: Awaited<ReturnType<typeof normalizeImage>>[0], thumb: Awaited<ReturnType<typeof normalizeImage>>[1];
    try {
      const head = await this.storage.head(row.bucket, row.stagingKey);
      if (head.sizeBytes !== row.expectedBytes || head.mimeType !== row.inputMimeType || !head.etag) throw new InvalidStoredContent('Tipo ou tamanho diferente do declarado');
      const read = await this.storage.read(row.bucket, row.stagingKey, head.etag, row.expectedBytes);
      if (read.body.length !== row.expectedBytes || read.mimeType !== row.inputMimeType) throw new InvalidStoredContent('Upload incompleto ou alterado');
      [main, thumb] = await normalizeImage(read.body, row.inputMimeType, COMPANY_LOGO_IMAGE);
      // O temporário nunca é servido: as variantes aceitas vão para chaves próprias.
      for (const [key, body, name] of [[row.objectKey, main.body, 'logo.webp'], [row.thumbObjectKey, thumb.body, 'logo-128.webp']] as const) {
        const timeout = Math.min(R2_PUT_TIMEOUT_MS, deadline - Date.now());
        if (timeout <= 0) throw new Error('lease_expired');
        const signal = AbortSignal.timeout(timeout);
        await this.storage.put(row.bucket, key, body, 'image/webp', name, signal);
        signal.throwIfAborted();
      }
    } catch (error) {
      if (error instanceof ObjectNotUploaded) { await release(); throw new ConflictException('A imagem ainda não chegou. Conclua o envio e tente novamente.'); }
      if (error instanceof InvalidStoredContent) {
        await this.database.db.update(companyLogoFiles).set({ status: 'REJECTED', leaseToken: null, leaseUntil: null, updatedAt: new Date() })
          .where(and(owned, eq(companyLogoFiles.status, 'PENDING')));
        this.logger.log({ event: 'company_logo_rejected', ...ctx, fileId: id, reason: error.message });
        throw new BadRequestException(error.message);
      }
      await release();
      this.unavailable('company_logo_complete', { ...ctx, fileId: id }, error);
    }
    const now = new Date();
    const [saved] = await this.database.db.update(companyLogoFiles).set({ status: 'READY', mimeType: 'image/webp', sizeBytes: main.body.length,
      width: main.width, height: main.height, sha256: createHash('sha256').update(main.body).digest('hex'), thumbSizeBytes: thumb.body.length,
      thumbWidth: thumb.width, thumbHeight: thumb.height, readyAt: now, unattachedExpiresAt: new Date(now.getTime() + READY_TTL_MS), updatedAt: now,
      leaseToken: null, leaseUntil: null,
    }).where(and(owned, eq(companyLogoFiles.status, 'PENDING'),
      gt(companyLogoFiles.leaseUntil, sql`clock_timestamp() + ${CLEANUP_GRACE_MS} * interval '1 millisecond'`))).returning();
    if (!saved) this.unavailable('company_logo_complete', { ...ctx, fileId: id }, new Error('lease_lost'));
    return { file: publicFile(saved), expiresAt: saved.unattachedExpiresAt!.toISOString() };
  }

  /** Mesmas respostas do complete anterior; a concorrente espera o lease como antes esperava a trava da linha (até R2_PUT_TIMEOUT_MS). */
  private async acquireLease(ctx: LogoContext, id: string) {
    const token = randomUUID(), waitUntil = Date.now() + R2_PUT_TIMEOUT_MS;
    for (;;) {
      const [row] = await this.database.db.select().from(companyLogoFiles).where(this.own(ctx, id)).limit(1);
      if (!row) throw new NotFoundException('Foto não encontrada');
      if (row.status === 'READY' && row.unattachedExpiresAt && row.unattachedExpiresAt <= new Date()) throw new GoneException(EXPIRED_READY);
      if (row.status === 'READY' || row.status === 'ACTIVE') return { done: { file: publicFile(row), expiresAt: row.unattachedExpiresAt?.toISOString() ?? null } };
      if (row.status !== 'PENDING' || row.uploadExpiresAt <= new Date()) throw new GoneException(EXPIRED_UPLOAD);
      const [claimed] = await this.database.db.update(companyLogoFiles).set({
        leaseToken: token, leaseUntil: sql`clock_timestamp() + ${LOGO_LEASE_MS} * interval '1 millisecond'`, updatedAt: new Date(),
      }).where(and(this.own(ctx, id), eq(companyLogoFiles.status, 'PENDING'), gt(companyLogoFiles.uploadExpiresAt, sql`clock_timestamp()`), logoLeaseFree)).returning();
      if (claimed?.leaseUntil) return { row: claimed, token, deadline: claimed.leaseUntil.getTime() - CLEANUP_GRACE_MS };
      if (Date.now() >= waitUntil) this.unavailable('company_logo_complete', { ...ctx, fileId: id }, new Error('lease_busy'));
      await delay(200);
    }
  }

  private own(ctx: LogoContext, id: string) {
    return and(eq(companyLogoFiles.id, id), eq(companyLogoFiles.companyId, ctx.companyId), eq(companyLogoFiles.createdByUserId, ctx.userId))!;
  }

  async setLogo(ctx: LogoContext, logoId: string | null) {
    const outcome = await this.database.db.transaction(async tx => {
      // Mesma ordem de travas de CompaniesService.update: empresa primeiro, depois arquivos por ID.
      await tx.execute(sql`select id from companies where id = ${ctx.companyId} for update`);
      const membership = await requireMembershipPermission(tx, ctx.userId, ctx.companyId, 'company.edit', 'PUT /companies/current/logo', 'write');
      const [company] = await tx.select().from(companies).where(and(eq(companies.id, ctx.companyId), eq(companies.status, 'ACTIVE'))).limit(1);
      if (!company) throw new NotFoundException('Empresa não encontrada');
      if (company.logoId === logoId) return { company, membership, previous: undefined };
      const ids = [...new Set([company.logoId, logoId].filter((value): value is string => !!value))].sort();
      const files = ids.length ? await tx.select().from(companyLogoFiles)
        .where(and(eq(companyLogoFiles.companyId, ctx.companyId), inArray(companyLogoFiles.id, ids))).orderBy(companyLogoFiles.id).for('update') : [];
      if (company.logoId) {
        const current = files.find(f => f.id === company.logoId);
        if (!current || current.status !== 'ACTIVE' || current.objectDeletedAt) throw new ConflictException('Foto atual inconsistente. Recarregue a empresa.');
      }
      if (logoId) {
        const next = files.find(f => f.id === logoId && f.createdByUserId === ctx.userId);
        if (!next) throw new NotFoundException('Foto não encontrada');
        if (next.status !== 'READY') throw new ConflictException('A foto ainda não está pronta');
        if (!next.unattachedExpiresAt || next.unattachedExpiresAt <= new Date()) throw new GoneException(EXPIRED_READY);
      }
      const now = new Date();
      // A anterior sai de ACTIVE antes da nova entrar, por causa do índice único parcial.
      if (company.logoId) await tx.update(companyLogoFiles).set({ status: 'DELETING', deletedAt: now, updatedAt: now }).where(eq(companyLogoFiles.id, company.logoId));
      if (logoId) await tx.update(companyLogoFiles).set({ status: 'ACTIVE', unattachedExpiresAt: null, updatedAt: now }).where(eq(companyLogoFiles.id, logoId));
      const [saved] = await tx.update(companies).set({ logoId, updatedAt: now }).where(eq(companies.id, ctx.companyId)).returning();
      return { company: saved, membership, previous: company.logoId };
    });
    if (outcome.previous !== undefined) this.logger.log({ event: 'company_logo_changed', ...ctx, previousLogoId: outcome.previous, logoId });
    return { ...outcome.company, ...presentMembership(outcome.membership) };
  }

  async access(userId: string) {
    // R10: vínculo ativo, empresa ativa e disponibilidade vêm do resolvedor; a leitura roda com essas empresas no contexto.
    const memberships = await resolveMemberships(this.database.db, userId, 'all');
    if (!memberships.length) return { items: [] };
    const rows = await runAsMember(userId, memberships, () => this.database.db
      .select({ companyId: companies.id, logoId: companyLogoFiles.id, bucket: companyLogoFiles.bucket, key: companyLogoFiles.thumbObjectKey })
      .from(companies)
      .innerJoin(companyLogoFiles, and(eq(companyLogoFiles.id, companies.logoId), eq(companyLogoFiles.companyId, companies.id)))
      .where(and(inArray(companies.id, memberships.map((m) => m.actor.companyId)), eq(companyLogoFiles.status, 'ACTIVE'), isNull(companyLogoFiles.objectDeletedAt))));
    if (!rows.length) return { items: [] };
    try {
      const expiresAt = new Date(Date.now() + ACCESS_TTL_SECONDS * 1000).toISOString();
      // A assinatura é local (sem chamada ao R2); só a miniatura é servida nesta entrega.
      // O cliente agenda a renovação por expiresInSeconds (relógio dele); expiresAt é só informativo (Spec D13).
      const items = await Promise.all(rows.map(async row => ({ companyId: row.companyId, logoId: row.logoId, expiresAt, expiresInSeconds: ACCESS_TTL_SECONDS,
        url: await this.storage.signDownload(row.bucket, row.key, 'logo-128.webp', 'image/webp', false, ACCESS_TTL_SECONDS) })));
      return { items };
    } catch (error) { this.unavailable('company_logo_access', { userId }, error); }
  }

  /** Assina a miniatura ativa para a pré-visualização autenticada do formulário. */
  async previewLogoUrl(companyId: string): Promise<string | null> {
    const [row] = await this.database.db.select({ bucket: companyLogoFiles.bucket, key: companyLogoFiles.thumbObjectKey })
      .from(companies)
      .innerJoin(companyLogoFiles, and(eq(companyLogoFiles.id, companies.logoId), eq(companyLogoFiles.companyId, companies.id)))
      .where(and(eq(companies.id, companyId), eq(companyLogoFiles.status, 'ACTIVE'), isNull(companyLogoFiles.objectDeletedAt)))
      .limit(1);
    if (!row) return null;
    try {
      return await this.storage.signDownload(row.bucket, row.key, 'logo-128.webp', 'image/webp', false, PREVIEW_LOGO_TTL_SECONDS);
    } catch (error) {
      this.logger.warn({ event: 'company_logo_preview_url_failed', companyId, errorType: error instanceof Error ? error.name : 'Unknown' });
      return null;
    }
  }

  /**
   * Imagem principal do logo ativo (WebP, até 1080 px) para documentos gerados no servidor, como o PDF da proposta.
   * Sem logo, sem armazenamento ou com falha na leitura devolve null: o documento sai sem a imagem.
   */
  async readDocumentLogo(companyId: string): Promise<Buffer | null> {
    try {
      const [row] = await this.database.db.select({ bucket: companyLogoFiles.bucket, key: companyLogoFiles.objectKey, sizeBytes: companyLogoFiles.sizeBytes })
        .from(companies)
        .innerJoin(companyLogoFiles, and(eq(companyLogoFiles.id, companies.logoId), eq(companyLogoFiles.companyId, companies.id)))
        .where(and(eq(companies.id, companyId), eq(companyLogoFiles.status, 'ACTIVE'), isNull(companyLogoFiles.objectDeletedAt), eq(companyLogoFiles.mimeType, 'image/webp')))
        .limit(1);
      if (!row?.sizeBytes || !this.storage.config) return null;
      return await this.storage.readFinalObject(row.bucket, row.key, row.sizeBytes, 'image/webp', DOCUMENT_LOGO_TIMEOUT_MS);
    } catch (error) {
      this.logger.warn({ event: 'company_logo_document_read_failed', companyId, errorType: error instanceof Error ? error.name : 'Unknown' });
      return null;
    }
  }

  /** A página pública recebe bytes, sem URL de armazenamento nem identificadores da chave. */
  async readPublicThumbnail(bucket: string, key: string, sizeBytes: number): Promise<Buffer | null> {
    if (!Number.isInteger(sizeBytes) || sizeBytes < 1 || sizeBytes > PUBLIC_THUMBNAIL_LIMIT) return null;
    try {
      const body = await this.storage.readFinalObject(bucket, key, sizeBytes, 'image/webp', PUBLIC_THUMBNAIL_TIMEOUT_MS);
      return body;
    } catch {
      this.logger.warn({ event: 'company_logo_public_read_failed' });
      return null;
    }
  }

  private unavailable(event: string, ids: Partial<LogoContext & { fileId: string }>, error: unknown): never {
    if (error instanceof ServiceUnavailableException) throw error;
    this.logger.warn({ event, ...ids, errorType: error instanceof Error ? error.name : 'Unknown' });
    throw new ServiceUnavailableException('Armazenamento temporariamente indisponível. Tente novamente em instantes.');
  }
}
