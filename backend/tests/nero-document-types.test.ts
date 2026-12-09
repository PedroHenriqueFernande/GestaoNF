// Tipos de documento do Nero (Spec Nero XMLs D11): lista fechada PDF/ZIP, PDF quando ausente, extensão coerente.
import { randomUUID } from 'node:crypto';
import { stagingMaxFileBytes } from '../src/assistant/documents/waha-pdf-staging.service.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DatabaseService } from '../src/database/database.module.js';
import { documentMimeType, WhatsAppOutboundService, type OutboundDocument } from '../src/whatsapp/whatsapp-outbound.service.js';

type Staged = Extract<OutboundDocument, { kind: 'WAHA_STAGED' }>;
const staged = (fileName: string, mimeType?: string) => ({ kind: 'WAHA_STAGED', stagingId: randomUUID(), fileName, ...(mimeType ? { mimeType } : {}) }) as Staged;
const input = (document: OutboundDocument) => ({
  connectionId: randomUUID(), recipientId: '5511999999999', body: 'XMLs das NFS-e de 11/2026', logicalKey: `k-${randomUUID()}`,
  linkId: randomUUID(), companyId: randomUUID(), companyLinkId: randomUUID(), conversationId: randomUUID(), document,
});

describe('documentMimeType', () => {
  it('ausente vale PDF; PDF e ZIP passam; outro tipo é nulo', () => {
    expect(documentMimeType(staged('a.pdf'))).toBe('application/pdf');
    expect(documentMimeType(staged('a.pdf', 'application/pdf'))).toBe('application/pdf');
    expect(documentMimeType(staged('a.zip', 'application/zip'))).toBe('application/zip');
    expect(documentMimeType(staged('a.exe', 'application/x-msdownload'))).toBeNull();
    expect(documentMimeType(staged('a.pdf', 'toString'))).toBeNull();
  });
});

describe('enqueueDocument', () => {
  afterEach(() => vi.restoreAllMocks());
  const service = new WhatsAppOutboundService({ db: {} } as unknown as DatabaseService);
  // A gravação em si é coberta pelas suítes de integração; aqui só a validação que vem antes dela.
  const enqueue = () => vi.spyOn(WhatsAppOutboundService.prototype as unknown as { enqueue: (...args: unknown[]) => Promise<unknown> }, 'enqueue').mockResolvedValue({ id: 'saida' });

  it('aceita ZIP com .zip e PDF sem tipo com .pdf', async () => {
    const spy = enqueue();
    await service.enqueueDocument(input(staged('XMLs-11222333000181-2026-11.zip', 'application/zip')));
    await service.enqueueDocument(input(staged('relatorio.pdf')));
    expect(spy).toHaveBeenCalledTimes(2);
  });

  it('recusa tipo fora da lista e extensão incoerente com o tipo', async () => {
    const spy = enqueue();
    await expect(service.enqueueDocument(input(staged('a.exe', 'application/x-msdownload')))).rejects.toThrow('Documento inválido');
    await expect(service.enqueueDocument(input(staged('a.pdf', 'application/zip')))).rejects.toThrow('Documento inválido');
    await expect(service.enqueueDocument(input(staged('a.zip')))).rejects.toThrow('Documento inválido');
    expect(spy).not.toHaveBeenCalled();
  });
});

describe('stagingMaxFileBytes (Spec Nero XMLs RN9)', () => {
  afterEach(() => vi.unstubAllEnvs());
  it('NERO_WAHA_PDF_MAX_BYTES só reduz o teto de 25 MiB', () => {
    vi.stubEnv('NERO_WAHA_PDF_MAX_BYTES', '');
    expect(stagingMaxFileBytes()).toBe(25 * 1024 * 1024);
    vi.stubEnv('NERO_WAHA_PDF_MAX_BYTES', '1000');
    expect(stagingMaxFileBytes()).toBe(1000);
    vi.stubEnv('NERO_WAHA_PDF_MAX_BYTES', String(100 * 1024 * 1024));
    expect(stagingMaxFileBytes()).toBe(25 * 1024 * 1024);
  });
});

describe('XML único (Spec Nero NFS-e RN30)', () => {
  afterEach(() => vi.restoreAllMocks());
  const service = new WhatsAppOutboundService({ db: {} } as unknown as DatabaseService);

  it('application/xml passa com .xml e é recusado com outra extensão', async () => {
    const spy = vi.spyOn(WhatsAppOutboundService.prototype as unknown as { enqueue: (...args: unknown[]) => Promise<unknown> }, 'enqueue').mockResolvedValue({ id: 'saida' });
    expect(documentMimeType(staged('nfse-123.xml', 'application/xml'))).toBe('application/xml');
    await service.enqueueDocument(input(staged('nfse-123.xml', 'application/xml')));
    await expect(service.enqueueDocument(input(staged('nfse-123.pdf', 'application/xml')))).rejects.toThrow('Documento inválido');
    expect(spy).toHaveBeenCalledTimes(1);
  });
});
