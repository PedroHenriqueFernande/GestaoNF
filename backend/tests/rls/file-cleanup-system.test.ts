import * as s from '@gestaonf/database/schema';
import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { SystemDatabaseService } from '../../src/database/system-database.service.js';
import { currentContext } from '../../src/database/tenant-context.js';
import { FileCleanupService } from '../../src/files/file-cleanup.js';
import type { R2StorageService } from '../../src/files/r2-storage.service.js';
import { createTestDatabase, roleClientsOf, seedCompany } from '../helpers/crm-test-env.js';

let env: Awaited<ReturnType<typeof createTestDatabase>>;
let a: Awaited<ReturnType<typeof seedCompany>>, b: typeof a;
beforeAll(async () => { env = await createTestDatabase('rls_fclean'); await env.migrate(); a = await seedCompany(env.db, 'A'); b = await seedCompany(env.db, 'B'); });
afterAll(async () => { await env?.drop(); });

const HOUR = 3_600_000;
async function file(company: typeof a, patch: Partial<typeof s.storedFiles.$inferInsert>) {
  const id = randomUUID();
  await env.db.insert(s.storedFiles).values({
    id, companyId: company.companyId, createdByUserId: company.ownerId, requestKey: randomUUID(), requestHash: 'a'.repeat(64),
    fileName: 'x.pdf', mimeType: 'application/pdf', expectedBytes: 10, bucket: 'bucket-teste',
    stagingKey: `uploads/${id}`, objectKey: `files/${id}/original.pdf`, expiresAt: new Date(Date.now() - 2 * HOUR), ...patch,
  });
  return id;
}
const keysOf = (id: string) => [`uploads/${id}`, `files/${id}/original.pdf`];
function storage(onRemove: (key: string) => Promise<void> = async () => undefined) {
  const removed: string[] = [];
  return { removed, enabled: true, remove: vi.fn(async (_bucket: string, key: string) => {
    expect(currentContext()).toBeUndefined();
    // Sem transação aberta segurando a linha: o admin consegue travá-la sem esperar.
    await env.client.unsafe('select id from stored_files where staging_key = $1 or object_key = $1 for update nowait', [key]);
    await onRemove(key); removed.push(key);
  }) };
}
const service = (r2: ReturnType<typeof storage>) =>
  new FileCleanupService(new SystemDatabaseService(roleClientsOf(env.db).systemClient), r2 as unknown as R2StorageService);
const row = async (id: string) => (await env.db.select().from(s.storedFiles).where(eq(s.storedFiles.id, id)))[0];
const readyRow = (): Partial<typeof s.storedFiles.$inferInsert> => ({ status: 'READY', sizeBytes: 10, sha256: 'b'.repeat(64), readyAt: new Date() });

describe('Spec RLS 03, R2 (T-V3): limpeza de arquivos no pool system', () => {
  it('atravessa empresas: DELETING em A, READY sem venda vencido em B e PENDING vencido em A', async () => {
    const deleting = await file(a, { status: 'DELETING', stagingCleanedAt: new Date() });
    const unattached = await file(b, { ...readyRow(), unattachedExpiresAt: new Date(Date.now() - HOUR) });
    const pending = await file(a, { status: 'PENDING' });
    const r2 = storage();
    expect(await service(r2).run()).toEqual({ cleaned: 3, failed: 0 });
    expect(await row(deleting)).toMatchObject({ status: 'DELETED', putLeaseToken: null, putLeaseUntil: null });
    expect(await row(unattached)).toMatchObject({ status: 'EXPIRED', putLeaseToken: null });
    expect(await row(pending)).toMatchObject({ status: 'EXPIRED', putLeaseToken: null });
    for (const id of [deleting, unattached, pending]) expect((await row(id)).objectDeletedAt).not.toBeNull();
    for (const key of [`files/${deleting}/original.pdf`, ...keysOf(unattached), ...keysOf(pending)]) expect(r2.removed.filter((item) => item === key)).toHaveLength(1);
    expect(r2.removed).not.toContain(`uploads/${deleting}`);
  });

  it('controles ficam intocados: READY ainda anexável e PENDING com lease ativo', async () => {
    const attachable = await file(a, { ...readyRow(), expiresAt: new Date(Date.now() + HOUR), stagingCleanedAt: new Date(), unattachedExpiresAt: new Date(Date.now() + HOUR) });
    const leased = await file(a, { status: 'PENDING', putLeaseToken: randomUUID(), putLeaseUntil: new Date(Date.now() + HOUR) });
    const r2 = storage();
    expect(await service(r2).run()).toEqual({ cleaned: 0, failed: 0 });
    expect(r2.removed).toEqual([]);
    expect(await row(attachable)).toMatchObject({ status: 'READY', objectDeletedAt: null });
    expect(await row(leased)).toMatchObject({ status: 'PENDING', objectDeletedAt: null, stagingCleanedAt: null });
  });

  it('duas execuções concorrentes removem cada objeto uma vez', async () => {
    const ids = await Promise.all(Array.from({ length: 5 }, () => file(a, { status: 'DELETING', stagingCleanedAt: new Date() })));
    const r2 = storage(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
    const svc = service(r2);
    const [one, two] = await Promise.all([svc.run(), svc.run()]);
    expect(one.cleaned + two.cleaned).toBe(5);
    expect(one.failed + two.failed).toBe(0);
    for (const id of ids) expect(r2.removed.filter((key) => key === `files/${id}/original.pdf`)).toHaveLength(1);
  });

  it('falha no R2 libera o lease e a execução seguinte conclui', async () => {
    const id = await file(a, { status: 'DELETING', stagingCleanedAt: new Date() });
    let fail = true;
    const r2 = storage(async () => { if (fail) { fail = false; throw new Error('R2 fora'); } });
    const svc = service(r2);
    expect(await svc.run()).toEqual({ cleaned: 0, failed: 1 });
    expect(await row(id)).toMatchObject({ status: 'DELETING', putLeaseToken: null, putLeaseUntil: null, objectDeletedAt: null });
    expect(await svc.run()).toEqual({ cleaned: 1, failed: 0 });
    expect(await row(id)).toMatchObject({ status: 'DELETED' });
  });

  it('armazenamento desligado não faz nada', async () => {
    await file(a, { status: 'DELETING' });
    const r2 = { ...storage(), enabled: false };
    expect(await service(r2).run()).toEqual({ cleaned: 0, failed: 0 });
    expect(r2.remove).not.toHaveBeenCalled();
  });
});
