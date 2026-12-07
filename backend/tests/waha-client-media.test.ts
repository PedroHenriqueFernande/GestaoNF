import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WahaClient, WahaTransientError } from '../src/whatsapp/waha.client.js';

const BASE = 'http://waha.test:3000';
const CHAT = '5511999999999@c.us';
const SHORT_ID = 'ABCDEF1234567890';
const MESSAGE_ID = `false_${CHAT}_${SHORT_ID}`;
const PDF = Buffer.from('%PDF-1.4 conteudo sintetico');

const lookupBody = (thumbnailBytes: number) => JSON.stringify({
  id: MESSAGE_ID, hasMedia: true,
  media: { url: `${BASE}/api/files/default/${SHORT_ID}.pdf`, mimetype: 'application/pdf' },
  _data: { Message: { documentMessage: { JPEGThumbnail: 'A'.repeat(thumbnailBytes) } }, RawMessage: { documentMessage: { JPEGThumbnail: 'A'.repeat(thumbnailBytes) } } },
});

const json = (body: string) => new Response(body, { status: 200, headers: { 'content-type': 'application/json' } });

describe('WahaClient.downloadMedia', () => {
  beforeEach(() => {
    vi.stubEnv('NERO_WAHA_BASE_URL', BASE);
    vi.stubEnv('NERO_WAHA_SESSION', 'default');
    vi.stubEnv('NERO_WAHA_ACCOUNT_ID', '5511000000000@c.us');
    vi.stubEnv('NERO_WAHA_DISPLAY_PHONE_NUMBER', '5511000000000');
    vi.stubEnv('NERO_WAHA_API_KEY', 'chave-sintetica');
    vi.stubEnv('NERO_WAHA_WEBHOOK_SECRET', 'segredo-sintetico');
  });
  afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

  const stubFetch = (lookup: string) => {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => String(url).includes('/api/files/')
      ? new Response(PDF, { status: 200, headers: { 'content-type': 'application/pdf' } })
      : json(lookup)));
  };
  const download = () => new WahaClient().downloadMedia(CHAT, MESSAGE_ID, { maxBytes: 25 * 1024 * 1024, expectedMimeType: 'application/pdf' });

  it('baixa o PDF quando o JSON da mensagem tem cerca de 92 KB por causa da miniatura em base64', async () => {
    const body = lookupBody(43_000);
    expect(Buffer.byteLength(body)).toBeGreaterThan(64 * 1024);
    stubFetch(body);
    const result = await download();
    expect(result.bytes.equals(PDF)).toBe(true);
    expect(result.mimeType).toBe('application/pdf');
  });

  it('mantém TOO_LARGE para um JSON de mensagem acima de 1 MiB', async () => {
    stubFetch(lookupBody(600_000));
    await expect(download()).rejects.toMatchObject({ name: 'WahaTransientError', code: 'TOO_LARGE' });
  });

  it('mantém o limite de 64 KiB nas demais chamadas', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => json(JSON.stringify({ status: 'WORKING', pad: 'A'.repeat(70_000) }))));
    const error = await new WahaClient().getSession().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(WahaTransientError);
    expect((error as WahaTransientError).code).toBe('TOO_LARGE');
  });

  it('o lookup de mídia usa o timeout de mídia (30 s) e as demais chamadas, o padrão (10 s)', async () => {
    const timeouts: number[] = [];
    const original = AbortSignal.timeout.bind(AbortSignal);
    vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms: number) => { timeouts.push(ms); return original(ms); });
    try {
      stubFetch(lookupBody(100));
      await download();
      expect(timeouts).toEqual([30_000, 30_000]);
      timeouts.length = 0;
      vi.stubGlobal('fetch', vi.fn(async () => json(JSON.stringify({ status: 'WORKING' }))));
      await new WahaClient().getSession();
      expect(timeouts).toEqual([10_000]);
    } finally { vi.restoreAllMocks(); }
  });
});
