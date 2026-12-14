import * as s from '@gestaonf/database/schema';
import { PDFDocument } from 'pdf-lib';
import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { BadRequestException, ConflictException, ServiceUnavailableException } from '@nestjs/common';
import { FilesService } from '../../src/files/files.service.js';
import { ObjectNotUploaded, type R2StorageService } from '../../src/files/r2-storage.service.js';
import { appDatabaseOf, createTestDatabase, seedCompany } from '../helpers/crm-test-env.js';
import { asCompany } from './context-kit.js';

let env: Awaited<ReturnType<typeof createTestDatabase>>;
let a: Awaited<ReturnType<typeof seedCompany>>;
beforeAll(async () => { env = await createTestDatabase('rls_fcomplete'); await env.migrate(); a = await seedCompany(env.db, 'A'); });
afterAll(async () => { await env?.drop(); });

async function validPdf() { const doc = await PDFDocument.create(); doc.addPage(); return Buffer.from(await doc.save()); }

type Hooks = { head?: () => Promise<void>; put?: (id: string) => Promise<void>; body?: Buffer };
/** R2 em memória. Cada chamada roda a sonda: a linha não pode estar travada por uma transação do serviço (Spec RLS 03, I7). */
function fakeR2(id: string, pdf: Buffer, hooks: Hooks = {}) {
  const probe = () => env.client.unsafe('select id from stored_files where id = $1 for update nowait', [id]);
  const calls = { head: 0, read: 0, put: 0 };
  return {
    calls, enabled: true,
    requireClient: () => ({}), config: { bucket: 'bucket-teste', companyQuotaBytes: 50 * 1024 * 1024 },
    head: vi.fn(async () => { calls.head++; await probe(); await hooks.head?.(); return { sizeBytes: pdf.length, mimeType: 'application/pdf', etag: '"e"' }; }),
    read: vi.fn(async () => { calls.read++; await probe(); return { body: hooks.body ?? pdf, mimeType: 'application/pdf' }; }),
    put: vi.fn(async () => { calls.put++; await probe(); await hooks.put?.(id); }),
  };
}
async function pendingFile(pdf: Buffer) {
  const id = randomUUID();
  await env.db.insert(s.storedFiles).values({
    id, companyId: a.companyId, createdByUserId: a.ownerId, requestKey: randomUUID(), requestHash: 'a'.repeat(64),
    fileName: 'x.pdf', mimeType: 'application/pdf', expectedBytes: pdf.length, bucket: 'bucket-teste',
    stagingKey: `uploads/${id}`, objectKey: `files/${id}/original.pdf`, expiresAt: new Date(Date.now() + 3_600_000),
  });
  return id;
}
const row = async (id: string) => (await env.db.select().from(s.storedFiles).where(eq(s.storedFiles.id, id)))[0];
const complete = (r2: ReturnType<typeof fakeR2>, id: string) =>
  asCompany(a.companyId, a.ownerId, () => new FilesService(appDatabaseOf(env.db), r2 as unknown as R2StorageService).complete({ companyId: a.companyId, userId: a.ownerId }, id));

describe('Spec RLS 03, R3 (T-V8): complete() com lease e R2 fora de transação', () => {
  it('(a) conclusão: READY, um put e nenhuma trava durante o I/O', async () => {
    const pdf = await validPdf(), id = await pendingFile(pdf), r2 = fakeR2(id, pdf);
    expect(await complete(r2, id)).toMatchObject({ id, status: 'READY' });
    expect(r2.calls).toEqual({ head: 1, read: 1, put: 1 });
    expect(await row(id)).toMatchObject({ status: 'READY', putLeaseToken: null });
  });

  it('(b) duas conclusões paralelas devolvem o mesmo arquivo READY com um put', async () => {
    const pdf = await validPdf(), id = await pendingFile(pdf), r2 = fakeR2(id, pdf, { put: async () => { await new Promise((resolve) => setTimeout(resolve, 300)); } });
    const [one, two] = await Promise.all([complete(r2, id), complete(r2, id)]);
    expect([one.id, two.id]).toEqual([id, id]);
    expect([one.status, two.status]).toEqual(['READY', 'READY']);
    expect(r2.calls.put).toBe(1);
  });

  it('(c) conteúdo inválido: 400, REJECTED e lease liberado', async () => {
    const pdf = await validPdf(), id = await pendingFile(pdf), r2 = fakeR2(id, pdf, { body: Buffer.alloc(pdf.length, 65) });
    await expect(complete(r2, id)).rejects.toBeInstanceOf(BadRequestException);
    expect(await row(id)).toMatchObject({ status: 'REJECTED', putLeaseToken: null, putLeaseUntil: null });
    expect(r2.calls.put).toBe(0);
  });

  it('(d) objeto ausente: 409, PENDING e lease liberado', async () => {
    const pdf = await validPdf(), id = await pendingFile(pdf), r2 = fakeR2(id, pdf, { head: async () => { throw new ObjectNotUploaded(); } });
    await expect(complete(r2, id)).rejects.toBeInstanceOf(ConflictException);
    expect(await row(id)).toMatchObject({ status: 'PENDING', putLeaseToken: null, putLeaseUntil: null });
  });

  it('(e) lease perdido no put: 503, a linha continua PENDING e o lease alheio não é liberado', async () => {
    const pdf = await validPdf(), id = await pendingFile(pdf), foreign = randomUUID();
    const r2 = fakeR2(id, pdf, { put: async (fileId) => { await env.db.update(s.storedFiles).set({ putLeaseToken: foreign }).where(eq(s.storedFiles.id, fileId)); } });
    await expect(complete(r2, id)).rejects.toBeInstanceOf(ServiceUnavailableException);
    // O 503 vem da finalização (o put foi chamado) e o complete não liberou um lease que já não era dele.
    expect(r2.calls.put).toBe(1);
    expect(await row(id)).toMatchObject({ status: 'PENDING', putLeaseToken: foreign });
  });
});
