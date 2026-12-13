import { companyOperational, companyReadable } from '../accounts/account-policy.js';
import { CompanyReadOnlyException } from '../permissions/actor.js';
import type { AccessMode } from '../permissions/permission-resolver.js';
import { BadRequestException, ConflictException, ForbiddenException, GoneException, Inject, Injectable, Logger, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { companies, companyUsers, storedFiles, users } from '@gestaonf/database/schema';
import { and, count, desc, eq, gt, ilike, inArray, isNull, like, lt, lte, ne, or, sql, type SQL } from 'drizzle-orm';
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { DatabaseService } from '../database/database.module.js';
import { CLEANUP_GRACE_MS, DOWNLOAD_TTL_SECONDS, EXTENSIONS, FILE_TYPES, IMAGE_MAX_BYTES, MAX_PENDING_UPLOADS, MAX_SALE_ATTACHMENTS, PDF_MAX_BYTES, R2_PUT_TIMEOUT_MS, UPLOAD_TTL_SECONDS, reservationBytes, safeFileName, type FileMime } from './files.config.js';
import { validateFileContent } from './file-content.js';
import { InvalidStoredContent, ObjectNotUploaded, R2StorageService } from './r2-storage.service.js';
import type { BeginUpload, FileListQuery } from './files.schemas.js';

export type FileContext = { companyId: string; userId: string };
export type ReceivedFileRejection = 'INVALID' | 'QUOTA' | 'STORAGE_DISABLED' | 'FAILED';

export class FileRejected extends Error {
  constructor(readonly code: ReceivedFileRejection) {
    super(code);
    this.name = 'FileRejected';
  }
}

type Tx = Parameters<Parameters<DatabaseService['db']['transaction']>[0]>[0];
type FileDb = DatabaseService['db'] | Tx;
type StoredFile = typeof storedFiles.$inferSelect;
type ReceivedPutClaim = { file: StoredFile; lease: { token: string; deadline: number } | null };

const PUT_RESULT_POLL_MS = 200;
const PUT_LEASE_MS = R2_PUT_TIMEOUT_MS + CLEANUP_GRACE_MS;
const databaseNow = sql`clock_timestamp()`;
/**
 * Chave do pedido de um arquivo descartado sem venda: liberada para o mesmo pedido poder guardar o arquivo de novo. Sem isso o
 * pedido seguinte encontraria a linha em DELETING (`previousUpload`) e o evento do arquivo ficaria envenenado. Só vale para arquivo
 * recebido pelo Nero (`staging_key` com o prefixo `nero/`): o envio da web mantém a chave e o replay da mesma Idempotency-Key segue Gone.
 */
const releasedRequestKey = sql`CASE WHEN ${storedFiles.stagingKey} LIKE 'nero/%' THEN left(${storedFiles.requestKey}, 80) || ':released:' || ${storedFiles.id} ELSE ${storedFiles.requestKey} END`;
const putLeaseAvailable = or(isNull(storedFiles.putLeaseUntil), lte(storedFiles.putLeaseUntil, databaseNow));

export function publicFile(row: StoredFile) {
  return { id: row.id, companyId: row.companyId, saleId: row.saleId, fileName: row.fileName, mimeType: row.mimeType, sizeBytes: row.sizeBytes ?? row.expectedBytes,
    status: row.status, width: row.width, height: row.height, pageCount: row.pageCount, createdAt: row.createdAt, readyAt: row.readyAt };
}

@Injectable()
export class FilesService {
  private readonly logger = new Logger(FilesService.name);
  constructor(@Inject(DatabaseService) private readonly database: DatabaseService, @Inject(R2StorageService) private readonly storage: R2StorageService) {}

  get storageEnabled() { return this.storage.enabled; }

  private async lockQuotaInTx(tx: Tx, companyId: string) {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`files:quota:${companyId}`}, 0))`);
  }

  /** Soma os objetos finais, as reservas pendentes e o staging sob o lock de cota. */
  private async quotaFits(tx: Tx, companyId: string, reserved: number) {
    const [usage] = await tx.select({ bytes: sql<number>`
      coalesce(sum(case
        when ${storedFiles.objectDeletedAt} is null and ${storedFiles.sizeBytes} is not null then ${storedFiles.sizeBytes}
        when ${storedFiles.status} = 'PENDING' and ${storedFiles.mimeType} <> 'application/pdf' then ${IMAGE_MAX_BYTES}
        when ${storedFiles.status} = 'PENDING' then ${storedFiles.expectedBytes}
        else 0
      end), 0)
      + coalesce(sum(case when ${storedFiles.stagingCleanedAt} is null then ${storedFiles.expectedBytes} else 0 end), 0)
    ` }).from(storedFiles).where(eq(storedFiles.companyId, companyId));
    return Number(usage.bytes) + reserved <= this.storage.config!.companyQuotaBytes;
  }

  private async previousUpload(tx: Tx, ctx: FileContext, requestKey: string, requestHash: string) {
    const [previous] = await tx.select().from(storedFiles).where(and(
      eq(storedFiles.companyId, ctx.companyId), eq(storedFiles.createdByUserId, ctx.userId), eq(storedFiles.requestKey, requestKey),
    )).limit(1);
    if (previous && previous.requestHash !== requestHash) throw new ConflictException('Chave de upload já utilizada com outro arquivo');
    return previous;
  }

  private async access(ctx: FileContext, mode: AccessMode, db: FileDb = this.database.db) {
    const [member] = await db.select({ userId: companyUsers.userId, tradeName: companies.tradeName, operational: sql<boolean>`${companyOperational(companies.id)}` }).from(companyUsers)
      .innerJoin(companies, eq(companies.id, companyUsers.companyId)).innerJoin(users, eq(users.id, companyUsers.userId))
      .where(and(eq(companyUsers.companyId, ctx.companyId), eq(companyUsers.userId, ctx.userId), eq(companyUsers.status, 'ACTIVE'), eq(companies.status, 'ACTIVE'), companyReadable(companies.id), eq(users.status, 'ACTIVE'))).limit(1);
    if (!member) throw new ForbiddenException('Sem acesso ativo à empresa');
    // Spec Planos 11.2: empresa só leitura aceita só consulta; envio, remoção e download são negados também aqui, além do guard.
    if (mode !== 'read' && !member.operational) throw new CompanyReadOnlyException(member.tradeName);
    return ctx;
  }
  private scope(a: FileContext) {
    // Anexos de venda seguem `sales.attachments_view` (rota); upload ainda não anexado só para quem enviou (P6).
    return and(eq(storedFiles.companyId, a.companyId), or(eq(storedFiles.createdByUserId, a.userId), sql`${storedFiles.saleId} IS NOT NULL`))!;
  }
  private async file(ctx: FileContext, id: string, mode: AccessMode, db: FileDb = this.database.db, lock = false) {
    const a = await this.access(ctx, mode, db);
    const query = db.select().from(storedFiles).where(and(this.scope(a), eq(storedFiles.id, id))).limit(1);
    const [row] = await (lock ? query.for('update') : query);
    if (!row) throw new NotFoundException('Arquivo não encontrado');
    return row;
  }
  async capabilities(ctx: FileContext) {
    await this.access(ctx, 'read');
    return { enabled: this.storage.enabled, mimeTypes: FILE_TYPES, imageMaxBytes: IMAGE_MAX_BYTES, pdfMaxBytes: PDF_MAX_BYTES, maxAttachments: MAX_SALE_ATTACHMENTS, uploadTtlSeconds: UPLOAD_TTL_SECONDS };
  }
  async begin(ctx: FileContext, input: BeginUpload, key: string) {
    await this.access(ctx, 'write'); this.storage.requireClient();
    const hash = createHash('sha256').update(JSON.stringify(input)).digest('hex');
    const record = await this.database.db.transaction(async tx => {
      await this.lockQuotaInTx(tx, ctx.companyId);
      await this.access(ctx, 'write', tx);
      const previous = await this.previousUpload(tx, ctx, key, hash);
      if (previous) return previous;
      const [pending] = await tx.select({ count: count() }).from(storedFiles)
        .where(and(
          eq(storedFiles.companyId, ctx.companyId), eq(storedFiles.createdByUserId, ctx.userId),
          isNull(storedFiles.stagingCleanedAt), like(storedFiles.stagingKey, 'uploads/%'),
        ));
      if (pending.count >= MAX_PENDING_UPLOADS) throw new ConflictException('Limite de uploads recentes atingido. Aguarde alguns minutos.');
      if (!(await this.quotaFits(tx, ctx.companyId, reservationBytes(input.mimeType, input.sizeBytes)))) {
        throw new BadRequestException('Limite de armazenamento da empresa atingido');
      }
      const id = randomUUID(), now = new Date();
      const [row] = await tx.insert(storedFiles).values({ id, companyId: ctx.companyId, createdByUserId: ctx.userId, requestKey: key, requestHash: hash,
        fileName: safeFileName(input.fileName, input.mimeType), mimeType: input.mimeType, expectedBytes: input.sizeBytes, bucket: this.storage.config!.bucket,
        stagingKey: `uploads/${ctx.companyId}/${id}/${randomUUID()}`, objectKey: `files/${ctx.companyId}/${id}/original.${EXTENSIONS[input.mimeType]}`,
        expiresAt: new Date(now.getTime() + UPLOAD_TTL_SECONDS * 1000), unattachedExpiresAt: new Date(now.getTime() + 24 * 60 * 60 * 1000) }).returning();
      return row;
    });
    if (record.status === 'READY' && (!record.unattachedExpiresAt || record.unattachedExpiresAt.getTime() > Date.now())) return { file: publicFile(record), upload: null };
    if (record.status !== 'PENDING' || record.expiresAt.getTime() <= Date.now()) throw new GoneException('Upload expirado ou encerrado. Selecione o arquivo novamente.');
    try {
      const seconds = Math.max(1, Math.floor((record.expiresAt.getTime() - Date.now()) / 1000));
      const url = await this.storage.signUpload(record.bucket, record.stagingKey, record.mimeType, record.expectedBytes, seconds);
      return { file: publicFile(record), upload: { url, method: 'PUT' as const, headers: { 'Content-Type': record.mimeType, 'Cache-Control': 'private, no-store' }, expiresAt: record.expiresAt } };
    } catch (error) { this.unavailable('sign_upload', error); }
  }

  /** Disputa a reserva durável antes do PUT. Repetições observam o resultado sem segurar transação ou lock. */
  private async acquireReceivedPut(record: StoredFile): Promise<ReceivedPutClaim> {
    const token = randomUUID();
    const waitUntil = Date.now() + R2_PUT_TIMEOUT_MS;
    let current: StoredFile | undefined = record;
    while (current) {
      if (current.status === 'READY') return { file: current, lease: null };
      const now = Date.now();
      if (current.status !== 'PENDING' || now >= waitUntil) break;

      if (!current.putLeaseUntil || current.putLeaseUntil.getTime() <= now) {
        if (current.expiresAt.getTime() <= now) break;
        const [claimed] = await this.database.db.update(storedFiles).set({
          putLeaseToken: token, putLeaseUntil: sql`${databaseNow} + ${PUT_LEASE_MS} * interval '1 millisecond'`, updatedAt: databaseNow,
        }).where(and(
          eq(storedFiles.id, record.id), eq(storedFiles.status, 'PENDING'),
          gt(storedFiles.expiresAt, databaseNow), putLeaseAvailable,
        )).returning();
        if (claimed?.putLeaseUntil) {
          return { file: claimed, lease: { token, deadline: claimed.putLeaseUntil.getTime() - CLEANUP_GRACE_MS } };
        }
      }

      current = await this.database.db.query.storedFiles.findFirst({ where: eq(storedFiles.id, record.id) });
      const remaining = waitUntil - Date.now();
      if (current?.status === 'PENDING' && remaining > 0) {
        await delay(Math.min(PUT_RESULT_POLL_MS, remaining));
      }
    }
    throw new FileRejected('FAILED');
  }

  /** Reserva no banco e grava os bytes validados fora da transação. A limpeza recolhe reservas pendentes. */
  async storeReceivedFile(ctx: FileContext, input: { bytes: Buffer; mimeType: FileMime; fileName: string; requestKey: string }) {
    await this.access(ctx, 'write');
    const config = this.storage.config;
    if (!config || !this.storage.enabled) throw new FileRejected('STORAGE_DISABLED');

    let verified: Awaited<ReturnType<typeof validateFileContent>>;
    try {
      verified = await validateFileContent(input.bytes, input.mimeType);
    } catch (error) {
      if (error instanceof InvalidStoredContent) throw new FileRejected('INVALID');
      throw error;
    }
    const requestHash = createHash('sha256').update(verified.body).digest('hex');
    const record = await this.database.db.transaction(async (tx) => {
      await this.lockQuotaInTx(tx, ctx.companyId);
      await this.access(ctx, 'write', tx);
      const previous = await this.previousUpload(tx, ctx, input.requestKey, requestHash);
      if (previous) return previous;

      const size = verified.body.length;
      if (!(await this.quotaFits(tx, ctx.companyId, reservationBytes(input.mimeType, size)))) throw new FileRejected('QUOTA');
      const id = randomUUID();
      const now = Date.now();
      const [row] = await tx.insert(storedFiles).values({
        id, companyId: ctx.companyId, createdByUserId: ctx.userId, requestKey: input.requestKey, requestHash,
        fileName: safeFileName(input.fileName, input.mimeType), mimeType: input.mimeType, expectedBytes: size, bucket: config.bucket,
        // A chave de staging é um marcador. Nenhum objeto é escrito nela.
        stagingKey: `nero/${ctx.companyId}/${id}/${randomUUID()}`,
        objectKey: `files/${ctx.companyId}/${id}/original.${EXTENSIONS[input.mimeType]}`,
        expiresAt: new Date(now + UPLOAD_TTL_SECONDS * 1000),
        unattachedExpiresAt: new Date(now + 24 * 60 * 60 * 1000),
      }).returning();
      return row;
    });
    const { file, lease } = await this.acquireReceivedPut(record);
    if (!lease) return publicFile(file);
    const timeout = Math.min(R2_PUT_TIMEOUT_MS, lease.deadline - Date.now());
    if (timeout <= 0) throw new FileRejected('FAILED');

    try {
      const signal = AbortSignal.timeout(timeout);
      await this.storage.put(file.bucket, file.objectKey, verified.body, file.mimeType, file.fileName, signal);
      signal.throwIfAborted();
    } catch (error) {
      this.logger.warn({ event: 'nero_file_store_failed', fileId: file.id, errorType: error instanceof Error ? error.name : 'Unknown' });
      throw new FileRejected('FAILED');
    }
    const now = new Date();
    const [saved] = await this.database.db.update(storedFiles).set({
      status: 'READY', sizeBytes: verified.body.length, sha256: requestHash,
      width: verified.width, height: verified.height, pageCount: verified.pageCount,
      readyAt: now, stagingCleanedAt: now, updatedAt: now, putLeaseToken: null,
    }).where(and(
      eq(storedFiles.id, file.id), eq(storedFiles.status, 'PENDING'), eq(storedFiles.putLeaseToken, lease.token),
      gt(storedFiles.putLeaseUntil, sql`${databaseNow} + ${CLEANUP_GRACE_MS} * interval '1 millisecond'`),
    )).returning();
    if (!saved) throw new FileRejected('FAILED');
    return publicFile(saved);
  }

  async complete(ctx: FileContext, id: string) {
    await this.file(ctx, id, 'write'); this.storage.requireClient();
    let rejection: string | null = null;
    const result = await this.database.db.transaction(async tx => {
      const row = await this.file(ctx, id, 'write', tx, true);
      if (row.status === 'READY' && (!row.unattachedExpiresAt || row.unattachedExpiresAt.getTime() > Date.now())) return publicFile(row);
      if (row.status !== 'PENDING' || row.expiresAt.getTime() <= Date.now()) throw new GoneException('Upload expirado ou encerrado. Envie o arquivo novamente.');
      try {
        const object = await this.storage.head(row.bucket, row.stagingKey);
        if (object.sizeBytes !== row.expectedBytes || object.mimeType !== row.mimeType || !object.etag) throw new InvalidStoredContent('Tipo ou tamanho do arquivo diferente do informado');
        const uploaded = await this.storage.read(row.bucket, row.stagingKey, object.etag, row.expectedBytes);
        if (uploaded.body.length !== row.expectedBytes || uploaded.mimeType !== row.mimeType) throw new InvalidStoredContent('Conteúdo do upload inválido');
        const verified = await validateFileContent(uploaded.body, row.mimeType as FileMime);
        // Never expose the mutable staging key: accepted content is written to a different object.
        await this.storage.put(row.bucket, row.objectKey, verified.body, row.mimeType, row.fileName);
        const now = new Date();
        const [saved] = await tx.update(storedFiles).set({ status: 'READY', sizeBytes: verified.body.length, sha256: createHash('sha256').update(verified.body).digest('hex'),
          width: verified.width, height: verified.height, pageCount: verified.pageCount, readyAt: now, updatedAt: now }).where(eq(storedFiles.id, row.id)).returning();
        return publicFile(saved);
      } catch (error) {
        if (error instanceof ObjectNotUploaded) throw new ConflictException('O arquivo ainda não chegou. Conclua o upload e tente novamente.');
        if (error instanceof InvalidStoredContent) {
          rejection = error.message;
          await tx.update(storedFiles).set({ status: 'REJECTED', updatedAt: new Date() }).where(eq(storedFiles.id, id));
          return null;
        }
        this.unavailable('complete_upload', error);
      }
    });
    if (rejection) throw new BadRequestException(rejection);
    return result!;
  }
  async list(ctx: FileContext, query: FileListQuery) {
    const a = await this.access(ctx, 'read'), conditions: SQL[] = [this.scope(a), eq(storedFiles.status, 'READY'), sql`(${storedFiles.unattachedExpiresAt} is null or ${storedFiles.unattachedExpiresAt} > now())`];
    if (query.kind === 'PDF') conditions.push(eq(storedFiles.mimeType, 'application/pdf'));
    if (query.kind === 'IMAGE') conditions.push(ilike(storedFiles.mimeType, 'image/%'));
    if (query.search) conditions.push(ilike(storedFiles.fileName, `%${query.search.replace(/[\\%_]/g, '\\$&')}%`));
    const where = and(...conditions);
    const [rows, [total]] = await Promise.all([this.database.db.select().from(storedFiles).where(where).orderBy(desc(storedFiles.createdAt), desc(storedFiles.id)).limit(query.limit).offset(query.offset), this.database.db.select({ count: count() }).from(storedFiles).where(where)]);
    return { items: rows.map(publicFile), total: total.count, limit: query.limit, offset: query.offset };
  }
  async get(ctx: FileContext, id: string) { return publicFile(await this.file(ctx, id, 'read')); }
  async download(ctx: FileContext, id: string, disposition: 'inline' | 'attachment') {
    const row = await this.file(ctx, id, 'download');
    if (row.status !== 'READY' || (row.unattachedExpiresAt && row.unattachedExpiresAt.getTime() <= Date.now())) throw new GoneException('Arquivo indisponível');
    try {
      const url = await this.storage.signDownload(row.bucket, row.objectKey, row.fileName, row.mimeType, disposition === 'attachment', DOWNLOAD_TTL_SECONDS);
      return { url, expiresAt: new Date(Date.now() + DOWNLOAD_TTL_SECONDS * 1000), fileName: row.fileName };
    } catch (error) { this.unavailable('download', error); }
  }
  async remove(ctx: FileContext, id: string) {
    await this.database.db.transaction(async tx => {
      const row = await this.file(ctx, id, 'write', tx, true);
      if (row.saleId) throw new ConflictException('Remova este anexo pelo editor da venda e salve as alterações');
      if (['DELETING', 'DELETED'].includes(row.status)) return;
      await tx.update(storedFiles).set({ status: 'DELETING', deletedAt: new Date(), updatedAt: new Date(), requestKey: releasedRequestKey }).where(eq(storedFiles.id, id));
    });
    // Deletion is durable: worker retries transient R2 failures. No new download links after this point.
  }
  /**
   * Descarta, na transação do chamador, um arquivo recebido ainda sem venda (o worker apaga o objeto). False se já foi
   * anexado ou não está pronto. A chave do pedido é liberada (`releasedRequestKey`), como em `remove`.
   */
  async discardUnattachedInTx(tx: Tx, ctx: FileContext, id: string): Promise<boolean> {
    const now = new Date();
    const [row] = await tx.update(storedFiles).set({ status: 'DELETING', deletedAt: now, updatedAt: now, requestKey: releasedRequestKey }).where(and(eq(storedFiles.id, id), eq(storedFiles.companyId, ctx.companyId), eq(storedFiles.createdByUserId, ctx.userId),
      isNull(storedFiles.saleId), eq(storedFiles.status, 'READY'))).returning({ id: storedFiles.id });
    return !!row;
  }
  async syncSaleInTx(tx: Tx, ctx: FileContext, saleId: string, attachmentIds: string[] | undefined) {
    if (attachmentIds === undefined) return;
    await this.access(ctx, 'write', tx);
    const rows = await tx.select().from(storedFiles).where(and(eq(storedFiles.companyId, ctx.companyId), or(eq(storedFiles.saleId, saleId), attachmentIds.length ? inArray(storedFiles.id, attachmentIds) : sql`false`))).orderBy(storedFiles.id).for('update');
    for (const id of attachmentIds) {
      const row = rows.find(file => file.id === id);
      if (!row || row.status !== 'READY' || (row.saleId && row.saleId !== saleId) || (!row.saleId && row.createdByUserId !== ctx.userId) || (row.unattachedExpiresAt && row.unattachedExpiresAt.getTime() <= Date.now())) throw new BadRequestException('Anexo inválido, indisponível ou de outra venda/empresa');
    }
    const now = new Date();
    for (const row of rows) {
      if (attachmentIds.includes(row.id)) await tx.update(storedFiles).set({ saleId, unattachedExpiresAt: null, updatedAt: now }).where(eq(storedFiles.id, row.id));
      else if (row.saleId === saleId) await tx.update(storedFiles).set({ saleId: null, status: 'DELETING', deletedAt: now, updatedAt: now }).where(eq(storedFiles.id, row.id));
    }
  }

  /**
   * Acrescenta anexos com a venda já travada pelo chamador.
   * O lock da venda garante o limite e os locks em ordem de ID impedem que o mesmo arquivo vá para dois pedidos.
   */
  async attachToSaleInTx(tx: Tx, ctx: FileContext, saleId: string, fileIds: string[]) {
    await this.access(ctx, 'write', tx);
    const rows = await tx.select().from(storedFiles)
      .where(and(eq(storedFiles.companyId, ctx.companyId), or(eq(storedFiles.saleId, saleId), inArray(storedFiles.id, fileIds))))
      .orderBy(storedFiles.id).for('update');
    const now = new Date();
    for (const id of fileIds) {
      const row = rows.find((file) => file.id === id);
      if (!row || row.status !== 'READY') throw new BadRequestException('Arquivo indisponível para anexar');
      if (row.saleId === saleId) throw new BadRequestException(`O arquivo ${row.fileName} já está anexado a este pedido`);
      if (row.saleId) throw new BadRequestException(`O arquivo ${row.fileName} já está anexado a outro pedido`);
      if (row.createdByUserId !== ctx.userId) throw new BadRequestException('Arquivo indisponível para anexar');
      if (row.unattachedExpiresAt && row.unattachedExpiresAt <= now) throw new GoneException(`O arquivo ${row.fileName} venceu; mande de novo`);
    }
    const active = rows.filter((file) => file.saleId === saleId && file.status === 'READY').length;
    if (active + fileIds.length > MAX_SALE_ATTACHMENTS) {
      throw new BadRequestException(`O pedido pode ter até ${MAX_SALE_ATTACHMENTS} anexos; ele já tem ${active}`);
    }
    const updated = await tx.update(storedFiles).set({ saleId, unattachedExpiresAt: null, updatedAt: now })
      .where(and(eq(storedFiles.companyId, ctx.companyId), inArray(storedFiles.id, fileIds))).returning();
    return updated.map(publicFile);
  }

  /** Desvincula os anexos e agenda a remoção dos objetos pelo worker. */
  async releaseSaleFilesInTx(tx: Tx, companyId: string, saleId: string) {
    const scope = and(eq(storedFiles.companyId, companyId), eq(storedFiles.saleId, saleId));
    const now = new Date();
    await tx.update(storedFiles).set({ status: 'DELETING', deletedAt: now, updatedAt: now })
      .where(and(scope, ne(storedFiles.status, 'DELETED')));
    await tx.update(storedFiles).set({ saleId: null, updatedAt: now }).where(scope);
  }

  async cleanup(limit = 30) {
    if (!this.storage.enabled) return { cleaned: 0, failed: 0 };
    const due = and(putLeaseAvailable, or(
      and(isNull(storedFiles.stagingCleanedAt), lt(storedFiles.expiresAt, new Date(Date.now() - CLEANUP_GRACE_MS))),
      eq(storedFiles.status, 'DELETING'),
      and(eq(storedFiles.status, 'READY'), isNull(storedFiles.saleId), lt(storedFiles.unattachedExpiresAt, new Date())),
    ));
    const candidates = await this.database.db.select({ id: storedFiles.id }).from(storedFiles).where(due).orderBy(storedFiles.updatedAt).limit(limit);
    let cleaned = 0, failed = 0;
    for (const candidate of candidates) {
      try {
        const didClean = await this.database.db.transaction(async tx => {
          const [row] = await tx.select().from(storedFiles).where(and(eq(storedFiles.id, candidate.id), due)).for('update', { skipLocked: true }).limit(1);
          if (!row) return false;
          const now = new Date(), patch: Partial<typeof storedFiles.$inferInsert> = { updatedAt: now };
          if (!row.stagingCleanedAt && row.expiresAt.getTime() + CLEANUP_GRACE_MS < now.getTime()) {
            await this.storage.remove(row.bucket, row.stagingKey); patch.stagingCleanedAt = now;
          }
          const expired = row.status === 'READY' && !row.saleId && row.unattachedExpiresAt && row.unattachedExpiresAt < now;
          if (row.status === 'DELETING' || row.status === 'REJECTED' || row.status === 'PENDING' || expired) {
            if (!row.objectDeletedAt) { await this.storage.remove(row.bucket, row.objectKey); patch.objectDeletedAt = now; }
            if (row.status === 'DELETING') patch.status = 'DELETED';
            else if (row.status === 'PENDING' || expired) patch.status = 'EXPIRED';
          }
          await tx.update(storedFiles).set(patch).where(eq(storedFiles.id, row.id));
          return true;
        });
        if (didClean) cleaned++;
      } catch (error) { failed++; this.logger.warn({ event: 'file_cleanup_failed', fileId: candidate.id, errorType: error instanceof Error ? error.name : 'Unknown' }); }
    }
    return { cleaned, failed };
  }
  private unavailable(event: string, error: unknown): never {
    if (error instanceof ServiceUnavailableException) throw error;
    this.logger.warn({ event, errorType: error instanceof Error ? error.name : 'Unknown' });
    throw new ServiceUnavailableException('Não foi possível acessar o armazenamento. Tente novamente em instantes.');
  }
}
