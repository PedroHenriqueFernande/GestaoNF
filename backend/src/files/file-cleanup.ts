import { Inject, Injectable, Logger } from '@nestjs/common';
import { storedFiles } from '@gestaonf/database/schema';
import { and, eq, isNull, lt, or, sql } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import { SystemDatabaseService } from '../database/system-database.service.js';
import { CLEANUP_GRACE_MS } from './files.config.js';
import { PUT_LEASE_MS, databaseNow, putLeaseAvailable } from './files.service.js';
import { R2StorageService } from './r2-storage.service.js';

type StoredFile = typeof storedFiles.$inferSelect;

/**
 * Spec RLS 03, R2: a limpeza atravessa empresas, por isso roda no pool system (F2).
 * Reivindica cada arquivo num UPDATE atômico (estado de intenção + lease), chama o R2 fora de transação
 * e só finaliza com o mesmo lease. O lease é o mesmo do envio (put_lease_*): um ator por objeto.
 */
@Injectable()
export class FileCleanupService {
  private readonly logger = new Logger(FileCleanupService.name);
  constructor(@Inject(SystemDatabaseService) private readonly system: SystemDatabaseService, @Inject(R2StorageService) private readonly storage: R2StorageService) {}

  private due(now: Date) {
    return and(putLeaseAvailable, or(
      and(isNull(storedFiles.stagingCleanedAt), lt(storedFiles.expiresAt, new Date(now.getTime() - CLEANUP_GRACE_MS))),
      eq(storedFiles.status, 'DELETING'),
      and(eq(storedFiles.status, 'READY'), isNull(storedFiles.saleId), lt(storedFiles.unattachedExpiresAt, now)),
      and(eq(storedFiles.status, 'EXPIRED'), isNull(storedFiles.objectDeletedAt)),
    ));
  }

  async run(limit = 30) {
    if (!this.storage.enabled) return { cleaned: 0, failed: 0 };
    const candidates = await this.system.db.select({ id: storedFiles.id }).from(storedFiles)
      .where(this.due(new Date())).orderBy(storedFiles.updatedAt).limit(limit);
    let cleaned = 0, failed = 0;
    for (const { id } of candidates) {
      const token = randomUUID();
      try {
        const row = await this.claim(id, token, new Date());
        if (!row) continue;
        if (await this.clean(row, token)) cleaned++; else failed++;
      } catch (error) {
        failed++;
        this.logger.warn({ event: 'file_cleanup_failed', fileId: id, errorType: error instanceof Error ? error.name : 'Unknown' });
        await this.system.db.update(storedFiles).set({ putLeaseToken: null, putLeaseUntil: null })
          .where(and(eq(storedFiles.id, id), eq(storedFiles.putLeaseToken, token))).catch(() => undefined);
      }
    }
    return { cleaned, failed };
  }

  /** Estado de intenção: READY vencido sem venda e PENDING vencido viram EXPIRED já na reivindicação (nada mais os anexa). */
  private async claim(id: string, token: string, now: Date): Promise<StoredFile | undefined> {
    const [row] = await this.system.db.update(storedFiles).set({
      status: sql`CASE WHEN ${storedFiles.status} = 'PENDING'
        OR (${storedFiles.status} = 'READY' AND ${storedFiles.saleId} IS NULL AND ${storedFiles.unattachedExpiresAt} < ${now.toISOString()}::timestamptz)
        THEN 'EXPIRED' ELSE ${storedFiles.status} END`,
      putLeaseToken: token, putLeaseUntil: sql`${databaseNow} + ${PUT_LEASE_MS} * interval '1 millisecond'`, updatedAt: now,
    }).where(and(eq(storedFiles.id, id), this.due(now))).returning();
    return row;
  }

  private async clean(row: StoredFile, token: string) {
    const removeStaging = !row.stagingCleanedAt && row.expiresAt.getTime() + CLEANUP_GRACE_MS < row.updatedAt.getTime();
    const removeObject = !row.objectDeletedAt && (row.status === 'DELETING' || row.status === 'REJECTED' || row.status === 'EXPIRED');
    if (removeStaging) await this.storage.remove(row.bucket, row.stagingKey);
    if (removeObject) await this.storage.remove(row.bucket, row.objectKey);
    const done = new Date();
    const [finished] = await this.system.db.update(storedFiles).set({
      ...(removeStaging ? { stagingCleanedAt: done } : {}),
      ...(removeObject ? { objectDeletedAt: done } : {}),
      ...(row.status === 'DELETING' ? { status: 'DELETED' as const } : {}),
      putLeaseToken: null, putLeaseUntil: null, updatedAt: done,
    }).where(and(eq(storedFiles.id, row.id), eq(storedFiles.putLeaseToken, token))).returning({ id: storedFiles.id });
    return !!finished;
  }
}
