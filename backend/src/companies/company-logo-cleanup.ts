// backend/src/companies/company-logo-cleanup.ts
import { Inject, Injectable, Logger } from '@nestjs/common';
import { companies, companyLogoFiles as f } from '@gestaonf/database/schema';
import { and, eq, inArray, isNull, lt, or, sql } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import { SystemDatabaseService } from '../database/system-database.service.js';
import { R2StorageService } from '../files/r2-storage.service.js';
import { LOGO_LEASE_MS, logoLeaseFree } from './company-logo.service.js';

type LogoFile = typeof f.$inferSelect;
const STAGING_GRACE_MS = 60_000;

/**
 * Spec RLS 04, R4: a limpeza do logo atravessa empresas, por isso roda no pool system (F2). Reivindica cada arquivo num UPDATE
 * atômico (estado de intenção + lease), chama o R2 fora de transação e só finaliza com o mesmo lease (padrão da Spec 03).
 * O objeto do logo em uso (companies.logo_id) nunca é removido; o staging vencido dele, sim (como antes).
 */
@Injectable()
export class CompanyLogoCleanupService {
  private readonly logger = new Logger(CompanyLogoCleanupService.name);
  constructor(@Inject(SystemDatabaseService) private readonly system: SystemDatabaseService, @Inject(R2StorageService) private readonly storage: R2StorageService) {}

  /** Mesmo critério de company-logo.service.ts:198-205 (antes da Spec 04), com o lease livre. Sem Date em sql cru (postgres.js; desvio T3 da 03). */
  private due(now: Date) {
    return and(logoLeaseFree, or(
      and(isNull(f.stagingCleanedAt), lt(f.uploadExpiresAt, new Date(now.getTime() - STAGING_GRACE_MS))),
      and(isNull(f.objectDeletedAt), or(
        inArray(f.status, ['REJECTED', 'EXPIRED', 'DELETING']),
        and(eq(f.status, 'PENDING'), lt(f.uploadExpiresAt, now)),
        and(eq(f.status, 'READY'), lt(f.unattachedExpiresAt, now)),
      )),
    ))!;
  }

  async run(limit = 30) {
    if (!this.storage.enabled) return { cleaned: 0, failed: 0 };
    const candidates = await this.system.db.select({ id: f.id }).from(f).where(this.due(new Date())).orderBy(f.updatedAt).limit(limit);
    let cleaned = 0, failed = 0;
    for (const { id } of candidates) {
      const token = randomUUID();
      try {
        const row = await this.claim(id, token, new Date());
        if (!row) continue;
        const outcome = await this.clean(row, token);
        if (outcome === 'cleaned') cleaned++;
        if (outcome === 'lost') failed++;
      } catch (error) {
        failed++;
        this.logger.warn({ event: 'company_logo_cleanup_failed', fileId: id, errorType: error instanceof Error ? error.name : 'Unknown' });
        await this.release(id, token).catch(() => undefined);
      }
    }
    return { cleaned, failed };
  }

  /** Estado de intenção: PENDING e READY vencidos viram EXPIRED já aqui (o setLogo só ativa READY). ACTIVE não muda. */
  private async claim(id: string, token: string, now: Date): Promise<LogoFile | undefined> {
    const [row] = await this.system.db.update(f).set({
      status: sql`CASE WHEN (${f.status} = 'PENDING' AND ${f.uploadExpiresAt} <= ${now.toISOString()}::timestamptz)
        OR (${f.status} = 'READY' AND ${f.unattachedExpiresAt} <= ${now.toISOString()}::timestamptz) THEN 'EXPIRED' ELSE ${f.status} END`,
      leaseToken: token, leaseUntil: sql`clock_timestamp() + ${LOGO_LEASE_MS} * interval '1 millisecond'`, updatedAt: now,
    }).where(and(eq(f.id, id), this.due(now))).returning();
    return row;
  }

  private async clean(row: LogoFile, token: string): Promise<'cleaned' | 'skipped' | 'lost'> {
    const now = row.updatedAt;
    const [referenced] = await this.system.db.select({ id: companies.id }).from(companies)
      .where(and(eq(companies.id, row.companyId), eq(companies.logoId, row.id))).limit(1);
    const removeStaging = !row.stagingCleanedAt && row.uploadExpiresAt.getTime() + STAGING_GRACE_MS < now.getTime();
    const removeObject = !referenced && !row.objectDeletedAt && ['REJECTED', 'EXPIRED', 'DELETING'].includes(row.status);
    if (!removeStaging && !removeObject) { await this.release(row.id, token); return 'skipped'; }
    if (removeStaging) await this.storage.remove(row.bucket, row.stagingKey);
    if (removeObject) {
      await this.storage.remove(row.bucket, row.thumbObjectKey);
      await this.storage.remove(row.bucket, row.objectKey);
    }
    const done = new Date();
    const [finished] = await this.system.db.update(f).set({
      ...(removeStaging ? { stagingCleanedAt: done } : {}),
      ...(removeObject ? { objectDeletedAt: done } : {}),
      ...(removeObject && row.status === 'DELETING' ? { status: 'DELETED' } : {}),
      leaseToken: null, leaseUntil: null, updatedAt: done,
    }).where(and(eq(f.id, row.id), eq(f.leaseToken, token))).returning({ id: f.id });
    return finished ? 'cleaned' : 'lost';
  }

  private release(id: string, token: string) {
    return this.system.db.update(f).set({ leaseToken: null, leaseUntil: null }).where(and(eq(f.id, id), eq(f.leaseToken, token)));
  }
}
