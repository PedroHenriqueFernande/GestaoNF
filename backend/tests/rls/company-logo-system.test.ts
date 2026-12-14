// backend/tests/rls/company-logo-system.test.ts
// Spec RLS 04: T-R8 (limpeza do logo no pool system) e T-R9 (complete() com lease, R2 fora de transação).
import * as s from '@gestaonf/database/schema';
import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import sharp from 'sharp';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { CompanyLogoCleanupService } from '../../src/companies/company-logo-cleanup.js';
import { CompanyLogoService } from '../../src/companies/company-logo.service.js';
import { SystemDatabaseService } from '../../src/database/system-database.service.js';
import { currentContext } from '../../src/database/tenant-context.js';
import { ObjectNotUploaded, type R2StorageService } from '../../src/files/r2-storage.service.js';
import { appDatabaseOf, createTestDatabase, roleClientsOf, seedCompany } from '../helpers/crm-test-env.js';
import { asCompany } from './context-kit.js';

let env: Awaited<ReturnType<typeof createTestDatabase>>;
let a: Awaited<ReturnType<typeof seedCompany>>, b: typeof a;
beforeAll(async () => { env = await createTestDatabase('rls_logo_sys'); await env.migrate(); a = await seedCompany(env.db, 'A'); b = await seedCompany(env.db, 'B'); }, 60_000);
afterAll(async () => { await env?.drop(); });

const HOUR = 3_600_000;
type LogoInsert = typeof s.companyLogoFiles.$inferInsert;
/** Linha de logo pelo admin, com as colunas obrigatórias (as de imagem só valem de fato em READY e ACTIVE). */
async function logo(company: typeof a, patch: Partial<LogoInsert>) {
  const id = randomUUID(), prefix = `company-logos/${company.companyId}/${id}`;
  await env.db.insert(s.companyLogoFiles).values({
    id, companyId: company.companyId, createdByUserId: company.ownerId, requestKey: randomUUID(), requestHash: 'a'.repeat(64), inputMimeType: 'image/webp', expectedBytes: 10,
    mimeType: 'image/webp', sizeBytes: 10, width: 128, height: 128, sha256: 'b'.repeat(64), thumbSizeBytes: 10, thumbWidth: 128, thumbHeight: 128,
    bucket: 'bucket-teste', stagingKey: `uploads/${prefix}`, objectKey: `${prefix}/logo.webp`, thumbObjectKey: `${prefix}/logo-128.webp`,
    status: 'DELETING', uploadExpiresAt: new Date(Date.now() - 2 * HOUR), readyAt: new Date(), ...patch,
  });
  return id;
}
const keysOf = (id: string, company: typeof a) => {
  const prefix = `company-logos/${company.companyId}/${id}`;
  return [`uploads/${prefix}`, `${prefix}/logo-128.webp`, `${prefix}/logo.webp`];
};
const row = async (id: string) => (await env.db.select().from(s.companyLogoFiles).where(eq(s.companyLogoFiles.id, id)))[0];

describe('T-R8 (Spec 04, R4): limpeza do logo no pool system', () => {
  function storage(onRemove: (key: string) => Promise<void> = async () => undefined) {
    const removed: string[] = [];
    return { removed, enabled: true, remove: vi.fn(async (_bucket: string, key: string) => {
      expect(currentContext()).toBeUndefined();
      // Sem transação aberta segurando a linha: o admin consegue travá-la sem esperar.
      await env.client.unsafe('select id from company_logo_files where $1 in (staging_key, object_key, thumb_object_key) for update nowait', [key]);
      await onRemove(key); removed.push(key);
    }) };
  }
  const service = (r2: ReturnType<typeof storage>) =>
    new CompanyLogoCleanupService(new SystemDatabaseService(roleClientsOf(env.db).systemClient), r2 as unknown as R2StorageService);

  it('(a) atravessa empresas: DELETING em A, READY vencido em B, PENDING vencido em A e REJECTED em B', async () => {
    const deleting = await logo(a, { status: 'DELETING' });
    const ready = await logo(b, { status: 'READY', unattachedExpiresAt: new Date(Date.now() - HOUR) });
    const pending = await logo(a, { status: 'PENDING' });
    const rejected = await logo(b, { status: 'REJECTED' });
    const r2 = storage();
    expect(await service(r2).run()).toEqual({ cleaned: 4, failed: 0 });
    expect(await row(deleting)).toMatchObject({ status: 'DELETED', leaseToken: null, leaseUntil: null });
    expect(await row(ready)).toMatchObject({ status: 'EXPIRED', leaseToken: null });
    expect(await row(pending)).toMatchObject({ status: 'EXPIRED', leaseToken: null });
    expect(await row(rejected)).toMatchObject({ status: 'REJECTED', leaseToken: null });
    for (const [id, company] of [[deleting, a], [ready, b], [pending, a], [rejected, b]] as const) {
      expect((await row(id)).objectDeletedAt).not.toBeNull();
      for (const key of keysOf(id, company)) expect(r2.removed.filter((item) => item === key), key).toHaveLength(1);
    }
  });

  it('(b) logo em uso: só o staging vencido é removido; o objeto e o estado ACTIVE ficam', async () => {
    const active = await logo(a, { status: 'ACTIVE' });
    await env.client`update companies set logo_id = ${active} where id = ${a.companyId}`;
    const r2 = storage();
    expect(await service(r2).run()).toEqual({ cleaned: 1, failed: 0 });
    expect(r2.removed).toEqual(keysOf(active, a).slice(0, 1));
    expect(await row(active)).toMatchObject({ status: 'ACTIVE', objectDeletedAt: null, leaseToken: null });
    expect((await row(active)).stagingCleanedAt).not.toBeNull();
  });

  it('(c) duas execuções concorrentes removem cada chave uma vez', async () => {
    const ids = await Promise.all(Array.from({ length: 5 }, () => logo(a, { status: 'DELETING' })));
    const r2 = storage(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
    const svc = service(r2);
    const [one, two] = await Promise.all([svc.run(), svc.run()]);
    expect(one.cleaned + two.cleaned).toBe(5);
    expect(one.failed + two.failed).toBe(0);
    for (const id of ids) for (const key of keysOf(id, a)) expect(r2.removed.filter((item) => item === key), key).toHaveLength(1);
  });

  it('(d) lease ativo não é tocado', async () => {
    const leased = await logo(a, { status: 'DELETING', leaseToken: randomUUID(), leaseUntil: new Date(Date.now() + HOUR) });
    const r2 = storage();
    expect(await service(r2).run()).toEqual({ cleaned: 0, failed: 0 });
    expect(r2.removed).toEqual([]);
    expect(await row(leased)).toMatchObject({ status: 'DELETING', objectDeletedAt: null, stagingCleanedAt: null });
  });

  it('(e) falha no R2 libera o lease e a execução seguinte conclui', async () => {
    const id = await logo(a, { status: 'DELETING' });
    let fail = true;
    const r2 = storage(async () => { if (fail) { fail = false; throw new Error('R2 fora'); } });
    const svc = service(r2);
    expect(await svc.run()).toEqual({ cleaned: 0, failed: 1 });
    expect(await row(id)).toMatchObject({ status: 'DELETING', leaseToken: null, leaseUntil: null, objectDeletedAt: null });
    expect(await svc.run()).toEqual({ cleaned: 1, failed: 0 });
    expect(await row(id)).toMatchObject({ status: 'DELETED' });
  });

  it('(f) armazenamento desligado não faz nada', async () => {
    await logo(a, { status: 'DELETING' });
    const r2 = { ...storage(), enabled: false };
    expect(await service(r2).run()).toEqual({ cleaned: 0, failed: 0 });
    expect(r2.remove).not.toHaveBeenCalled();
  });
});

describe('T-R9 (Spec 04, R5): complete() do logo com lease e o R2 fora de transação', () => {
  /** R2 falso: cada chamada confere, pelo admin, que nenhuma transação segura a linha (FOR UPDATE NOWAIT não pode falhar). */
  function r2Fake(id: () => string, png: Buffer, hooks: { head?: () => Promise<void>; read?: () => Promise<Buffer>; put?: (key: string) => Promise<void> } = {}) {
    const calls = { head: 0, read: 0, put: [] as string[] };
    const probe = () => env.client.unsafe('select id from company_logo_files where id = $1 for update nowait', [id()]);
    const fake = {
      calls, enabled: true, config: { bucket: 'bucket-teste' },
      requireClient: () => undefined,
      head: vi.fn(async () => { await probe(); calls.head++; await hooks.head?.(); return { sizeBytes: png.length, mimeType: 'image/png', etag: 'etag-1' }; }),
      read: vi.fn(async () => { await probe(); calls.read++; return { body: hooks.read ? await hooks.read() : png, mimeType: 'image/png' }; }),
      put: vi.fn(async (_bucket: string, key: string) => { await probe(); calls.put.push(key); await hooks.put?.(key); }),
    };
    return fake;
  }
  const pending = (png: Buffer, patch: Partial<LogoInsert> = {}) => logo(a, { status: 'PENDING', inputMimeType: 'image/png', expectedBytes: png.length, uploadExpiresAt: new Date(Date.now() + HOUR),
    mimeType: null, sizeBytes: null, width: null, height: null, sha256: null, thumbSizeBytes: null, thumbWidth: null, thumbHeight: null, readyAt: null, ...patch });
  const complete = (r2: ReturnType<typeof r2Fake>, id: string) =>
    asCompany(a.companyId, a.ownerId, () => new CompanyLogoService(appDatabaseOf(env.db), r2 as unknown as R2StorageService).complete({ companyId: a.companyId, userId: a.ownerId }, id));
  const statusOf = async (error: unknown) => (error as { getStatus?: () => number }).getStatus?.();
  let png: Buffer;
  beforeAll(async () => { png = await sharp({ create: { width: 300, height: 300, channels: 3, background: '#2f80ed' } }).png().toBuffer(); });

  it('(a) conclusão: READY, dois put (logo e miniatura) e a linha livre durante o R2', async () => {
    const id = await pending(png);
    const r2 = r2Fake(() => id, png);
    const result = await complete(r2, id);
    expect(result?.file).toMatchObject({ id, status: 'READY' });
    expect(r2.calls.put).toHaveLength(2);
    expect(await row(id)).toMatchObject({ status: 'READY', leaseToken: null, leaseUntil: null });
  });

  it('(b) duas conclusões simultâneas: mesmo id READY e dois put ao todo', async () => {
    const id = await pending(png);
    const r2 = r2Fake(() => id, png, { put: async () => { await new Promise((resolve) => setTimeout(resolve, 30)); } });
    const [one, two] = await Promise.all([complete(r2, id), complete(r2, id)]);
    expect(one?.file.id).toBe(id);
    expect(two?.file.id).toBe(id);
    expect(r2.calls.put).toHaveLength(2);
    expect(await row(id)).toMatchObject({ status: 'READY', leaseToken: null });
  });

  it('(c) bytes inválidos: 400, REJECTED e lease nulo', async () => {
    const id = await pending(png);
    const bad = Buffer.alloc(png.length, 1);
    const r2 = r2Fake(() => id, png, { read: async () => bad });
    const error = await complete(r2, id).then(() => null, (failure: unknown) => failure);
    expect(await statusOf(error)).toBe(400);
    expect(await row(id)).toMatchObject({ status: 'REJECTED', leaseToken: null, leaseUntil: null });
    expect(r2.calls.put).toHaveLength(0);
  });

  it('(d) objeto ainda não chegou: 409, a linha continua PENDING e o lease fica nulo', async () => {
    const id = await pending(png);
    const r2 = r2Fake(() => id, png, { head: async () => { throw new ObjectNotUploaded(); } });
    const error = await complete(r2, id).then(() => null, (failure: unknown) => failure);
    expect(await statusOf(error)).toBe(409);
    expect(await row(id)).toMatchObject({ status: 'PENDING', leaseToken: null, leaseUntil: null });
  });

  it('(e) lease trocado durante o put: 503, a linha continua PENDING e o lease alheio não é liberado', async () => {
    const id = await pending(png);
    const foreign: string[] = [];
    // O hook roda nos dois put e grava um token alheio a cada vez; o último é o que tem de sobrar na linha.
    const r2 = r2Fake(() => id, png, { put: async () => { const token = randomUUID(); foreign.push(token); await env.client`update company_logo_files set lease_token = ${token} where id = ${id}`; } });
    const error = await complete(r2, id).then(() => null, (failure: unknown) => failure);
    expect(await statusOf(error)).toBe(503);
    expect(r2.calls.put).toHaveLength(2);
    expect(foreign).toHaveLength(2);
    expect(await row(id)).toMatchObject({ status: 'PENDING', leaseToken: foreign[1] });
  });

  it('(f) READY vencido: 410 com a mensagem atual', async () => {
    const id = await pending(png, { status: 'READY', unattachedExpiresAt: new Date(Date.now() - HOUR), mimeType: 'image/webp', sizeBytes: 10, width: 128, height: 128,
      sha256: 'b'.repeat(64), thumbSizeBytes: 10, thumbWidth: 128, thumbHeight: 128, readyAt: new Date() });
    const r2 = r2Fake(() => id, png);
    const error = await complete(r2, id).then(() => null, (failure: unknown) => failure);
    expect(await statusOf(error)).toBe(410);
    expect((error as Error).message).toBe('Foto pronta expirada. Selecione a imagem novamente.');
  });
});
