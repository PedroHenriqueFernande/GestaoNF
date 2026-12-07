import { Injectable } from '@nestjs/common';
import { MediaRejectedError, sha256Matches } from './meta-media.client.js';
import { WAHA_DELIVERY_UNCONFIRMED, type DispatchResult } from './whatsapp-delivery.types.js';
import { MAX_PROVIDER_MESSAGE_ID } from './whatsapp.schemas.js';
import { readWahaConfig, type WahaWhatsAppConfig } from './whatsapp-config.js';

const DEFAULT_TIMEOUT_MS = 10_000;
const SEND_TIMEOUT_MS = 30_000;
const MEDIA_TIMEOUT_MS = 30_000;
const MEDIA_FILE_EXTENSION = /^\.[A-Za-z0-9]{1,10}$/;
const MAX_RESPONSE_BYTES = 64 * 1024;
/** O JSON da mensagem de mídia traz a miniatura em base64 repetida (um PDF real chegou a ~92 KB): limite próprio, só para esse lookup. */
const MEDIA_LOOKUP_MAX_BYTES = 1024 * 1024;
const CHAT_ID = /^[0-9]{5,30}@(?:c\.us|lid)$/;
/** ID serializado de mensagem 1:1 (`true|false_{chat}_{ID}`): captura o ID curto da chave. */
const MESSAGE_KEY_ID = /^(?:true|false)_[0-9]{5,30}@(?:c\.us|lid)_([A-Za-z0-9]{8,64})$/;
/** ID curto da mensagem a partir do ID serializado (ou o próprio ID, se já vier curto); `null` se não for um ID de mensagem. */
export const messageKeyId = (id: string): string | null => MESSAGE_KEY_ID.exec(id)?.[1] ?? (/^[A-Za-z0-9]{8,64}$/.test(id) ? id : null);
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/;
/** Recusas documentadas do WAHA, dadas antes de qualquer aceitação da mensagem. */
const REJECTED_STATUS = new Set([400, 404, 413, 422]);
const RETRYABLE_REJECTION: Record<number, string> = { 401: 'WAHA_AUTH', 403: 'WAHA_AUTH', 429: 'WAHA_RATE_LIMITED' };

/** Falha que pode passar com o tempo (rede, 5xx, chave ou sessão): quem chama tenta de novo. A mensagem só carrega um código fixo. */
export class WahaTransientError extends Error {
  constructor(readonly code: string) {
    super(`WAHA indisponível (${code})`);
    this.name = 'WahaTransientError';
  }
}

/** O WAHA respondeu de forma definitiva que não há resposta para o pedido (404, 400, 422, LID divergente). */
export class WahaRejectedError extends Error {
  constructor(readonly code: string) {
    super(`WAHA recusou o pedido (${code})`);
    this.name = 'WahaRejectedError';
  }
}

export type WahaSession = { status: string; accountId: string | null; engine: string | null };

const object = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;

/**
 * Cliente HTTP do WAHA para a sessão configurada. A origem vem sempre da configuração (nunca de mensagem ou
 * webhook), a chave segue só no cabeçalho `X-Api-Key`, redirecionamento é erro e nenhum erro carrega URL, chave,
 * LID, telefone ou corpo de resposta.
 */
@Injectable()
export class WahaClient {
  private config(): WahaWhatsAppConfig {
    try {
      return readWahaConfig();
    } catch {
      throw new WahaTransientError('CONFIG');
    }
  }

  private async readLimited(response: Response, signal: AbortSignal, maxBytes = MAX_RESPONSE_BYTES) {
    const declared = Number(response.headers.get('content-length'));
    if (Number.isFinite(declared) && declared > maxBytes) throw new WahaTransientError('TOO_LARGE');
    const reader = response.body?.getReader();
    if (!reader) return '';
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      if (signal.aborted) throw new WahaTransientError('TIMEOUT');
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) { await reader.cancel(); throw new WahaTransientError('TOO_LARGE'); }
      chunks.push(value);
    }
    return Buffer.concat(chunks).toString('utf8');
  }

  private async get(segments: string[], timeoutMs: number, query = '', maxBytes = MAX_RESPONSE_BYTES): Promise<unknown> {
    const config = this.config();
    const url = `${config.baseUrl}/${segments.map(encodeURIComponent).join('/')}${query}`;
    const signal = AbortSignal.timeout(timeoutMs);
    let text: string;
    try {
      const response = await fetch(url, { method: 'GET', headers: { 'x-api-key': config.apiKey, accept: 'application/json' }, redirect: 'error', signal });
      if (response.status === 404 || response.status === 400 || response.status === 422) { await response.body?.cancel(); throw new WahaRejectedError('NOT_FOUND'); }
      if (!response.ok) { await response.body?.cancel(); throw new WahaTransientError(`HTTP_${response.status >= 500 ? '5XX' : response.status}`); }
      text = await this.readLimited(response, signal, maxBytes);
    } catch (error) {
      if (error instanceof WahaRejectedError || error instanceof WahaTransientError) throw error;
      // Rede, TLS, redirecionamento ou tempo esgotado: sem a causa original, que pode conter a URL.
      throw new WahaTransientError(signal.aborted ? 'TIMEOUT' : 'NETWORK');
    }
    try {
      return JSON.parse(text) as unknown;
    } catch {
      throw new WahaTransientError('MALFORMED');
    }
  }

  /** `GET /api/sessions/{session}`: estado e conta pareada, para confirmar que a chave aponta para a sessão esperada. */
  async getSession(options: { timeoutMs?: number } = {}): Promise<WahaSession> {
    const config = this.config();
    const body = object(await this.get(['api', 'sessions', config.session], options.timeoutMs ?? DEFAULT_TIMEOUT_MS));
    if (!body || typeof body.status !== 'string') throw new WahaTransientError('MALFORMED');
    const me = object(body.me), engine = object(body.engine);
    return { status: body.status, accountId: typeof me?.id === 'string' ? me.id : null, engine: typeof engine?.engine === 'string' ? engine.engine : null };
  }

  /** `GET /api/{session}/lids/{lid}`: telefone (`@c.us`) do LID, ou `null` quando o WAHA não o conhece. */
  async getLid(lid: string, options: { timeoutMs?: number } = {}): Promise<{ pn: string | null }> {
    if (!/^[0-9]{5,30}@lid$/.test(lid)) throw new WahaRejectedError('INVALID_LID');
    const config = this.config();
    const body = object(await this.get(['api', config.session, 'lids', lid], options.timeoutMs ?? DEFAULT_TIMEOUT_MS));
    if (!body) throw new WahaTransientError('MALFORMED');
    // Resposta sobre outro LID nunca autoriza o pedido atual.
    if (body.lid !== undefined && body.lid !== lid) throw new WahaRejectedError('LID_MISMATCH');
    return { pn: typeof body.pn === 'string' && /^[1-9][0-9]{7,14}@c\.us$/.test(body.pn) ? body.pn : null };
  }

  /**
   * `POST /api/sendText`. Nunca lança por falha do pedido: o resultado diz se houve aceitação. Só recusa inequívoca
   * (HTTP 400/404/413/422, e 401/403/429 como retentáveis) é `REJECTED`. Timeout, conexão rompida, `5xx`, resposta
   * ilegível ou sem ID não provam que a mensagem não saiu: são `AMBIGUOUS` e nunca autorizam novo envio.
   */
  async sendText(chatId: string, text: string, options: { timeoutMs?: number } = {}): Promise<DispatchResult> {
    return this.dispatch('/api/sendText', chatId, (session) => ({ session, chatId, text }), options.timeoutMs);
  }

  /**
   * `POST /api/sendFile` com os bytes em base64 e a legenda. Mesmo contrato de resultado do `sendText`: uma tentativa,
   * resposta ambígua nunca autoriza reenvio. O corpo (bytes) nunca aparece em erro, log ou resultado.
   */
  async sendFile(chatId: string, file: { mimetype: string; filename: string; data: string }, caption: string, options: { timeoutMs?: number } = {}): Promise<DispatchResult> {
    return this.dispatch('/api/sendFile', chatId, (session) => ({ session, chatId, file, caption }), options.timeoutMs);
  }

  /** `POST /api/sendPoll`, opção única. Mesmo contrato de resultado do `sendText`: ambíguo nunca autoriza reenvio. */
  async sendPoll(chatId: string, poll: { name: string; options: readonly string[] }, options: { timeoutMs?: number } = {}): Promise<DispatchResult> {
    return this.dispatch('/api/sendPoll', chatId, (session) => ({ session, chatId, poll: { name: poll.name, options: [...poll.options], multipleAnswers: false } }), options.timeoutMs);
  }

  private async dispatch(path: string, chatId: string, body: (session: string) => unknown, timeoutMs?: number): Promise<DispatchResult> {
    let config: WahaWhatsAppConfig;
    try {
      config = readWahaConfig();
    } catch {
      // Configuração incompleta: nada saiu.
      return { kind: 'REJECTED', code: 'WAHA_CONFIG', retryable: true };
    }
    if (!CHAT_ID.test(chatId)) return { kind: 'REJECTED', code: 'WAHA_INVALID_CHAT', retryable: false };
    const signal = AbortSignal.timeout(timeoutMs ?? SEND_TIMEOUT_MS);
    const ambiguous = (httpStatus?: number): DispatchResult => ({ kind: 'AMBIGUOUS', code: WAHA_DELIVERY_UNCONFIRMED, httpStatus });
    let response: Response;
    try {
      response = await fetch(`${config.baseUrl}${path}`, {
        method: 'POST', redirect: 'error', signal,
        headers: { 'x-api-key': config.apiKey, 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify(body(config.session)),
      });
    } catch {
      // Sem a causa original, que pode conter a URL; o pedido pode ter sido recebido.
      return ambiguous();
    }
    try {
      const status = response.status;
      if (REJECTED_STATUS.has(status)) { await response.body?.cancel(); return { kind: 'REJECTED', code: 'WAHA_REJECTED', retryable: false, httpStatus: status }; }
      if (RETRYABLE_REJECTION[status]) { await response.body?.cancel(); return { kind: 'REJECTED', code: RETRYABLE_REJECTION[status], retryable: true, httpStatus: status }; }
      if (!response.ok) { await response.body?.cancel(); return ambiguous(status); }
      const parsed = object(JSON.parse(await this.readLimited(response, signal)));
      const raw = typeof parsed?.id === 'string' ? parsed.id : object(parsed?.id)?._serialized;
      if (typeof raw !== 'string' || !raw || raw.length > MAX_PROVIDER_MESSAGE_ID || CONTROL_CHARACTERS.test(raw)) return ambiguous(status);
      return { kind: 'ACCEPTED', providerMessageId: raw };
    } catch {
      return ambiguous(response.status);
    }
  }

  /**
   * Mídia de uma mensagem recebida: `GET /api/{session}/chats/{chat}/messages/{id}?downloadMedia=true` e depois o arquivo
   * em `/api/files/{session}/{id}.{ext}` da própria origem configurada. A URL devolvida nunca é obedecida às cegas: só
   * origem, caminho e sessão/mensagem esperados (sem credenciais, consulta, fragmento ou redirecionamento). O limite de
   * bytes vale pelo `Content-Length` e durante o streaming. MIME e hash (quando informado) precisam conferir.
   * Indisponibilidade é `WahaTransientError`; conteúdo fora do contrato é `MediaRejectedError`. Nenhum erro carrega URL,
   * chave, chat ou corpo.
   */
  async downloadMedia(chatId: string, messageId: string, options: { maxBytes: number; expectedMimeType: string | null; sha256?: string | null }): Promise<{ bytes: Buffer; mimeType: string }> {
    const config = this.config();
    if (!CHAT_ID.test(chatId) || !messageId || messageId.length > MAX_PROVIDER_MESSAGE_ID || CONTROL_CHARACTERS.test(messageId)) throw new MediaRejectedError('INVALID');
    const lookup = object(await this.get(['api', config.session, 'chats', chatId, 'messages', messageId], MEDIA_TIMEOUT_MS, '?downloadMedia=true', MEDIA_LOOKUP_MAX_BYTES));
    if (!lookup || typeof lookup.id !== 'string' || lookup.id !== messageId) throw new MediaRejectedError('INVALID');
    const info = object(lookup.media);
    if (lookup.hasMedia !== true || !info || typeof info.url !== 'string' || !info.url) throw new WahaTransientError('MEDIA_UNAVAILABLE');
    const declared = baseMime(info.mimetype);
    const expected = baseMime(options.expectedMimeType);
    if (!declared || (expected && declared !== expected)) throw new MediaRejectedError('INVALID');
    const fileUrl = permittedFileUrl(info.url, config, messageId);
    if (!fileUrl) throw new MediaRejectedError('INVALID');

    const signal = AbortSignal.timeout(MEDIA_TIMEOUT_MS);
    let response: Response;
    try {
      // `manual`: redirecionamento chega como resposta 3xx, que é recusada sem seguir o destino.
      response = await fetch(fileUrl, { method: 'GET', headers: { 'x-api-key': config.apiKey }, redirect: 'manual', signal });
    } catch {
      throw new WahaTransientError(signal.aborted ? 'TIMEOUT' : 'NETWORK');
    }
    const discard = () => response.body?.cancel().catch(() => undefined);
    if (response.status >= 300 && response.status < 400) { await discard(); throw new MediaRejectedError('INVALID'); }
    if (!response.ok || !response.body) { await discard(); throw new WahaTransientError(`HTTP_${response.status >= 500 ? '5XX' : response.status}`); }
    const served = baseMime(response.headers.get('content-type'));
    if (!served || served !== (expected ?? declared)) { await discard(); throw new MediaRejectedError('INVALID'); }
    const length = Number(response.headers.get('content-length') ?? '0');
    if (Number.isFinite(length) && length > options.maxBytes) { await discard(); throw new MediaRejectedError('TOO_LARGE'); }

    const reader = response.body.getReader();
    const chunks: Buffer[] = [];
    let size = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > options.maxBytes) { await reader.cancel().catch(() => undefined); throw new MediaRejectedError('TOO_LARGE'); }
        chunks.push(Buffer.from(value));
      }
    } catch (error) {
      if (error instanceof MediaRejectedError) throw error;
      throw new WahaTransientError(signal.aborted ? 'TIMEOUT' : 'NETWORK');
    }
    const bytes = Buffer.concat(chunks);
    if (options.sha256 && !sha256Matches(bytes, options.sha256)) throw new MediaRejectedError('INVALID');
    return { bytes, mimeType: served };
  }
}

const baseMime = (value: unknown) => typeof value === 'string' ? value.split(';')[0].trim().toLowerCase() || null : null;

/**
 * URL de arquivo devolvida pelo WAHA, só se estiver exatamente no contrato: mesma origem da configuração, caminho
 * `{base}/api/files/{sessão}/{mensagem}[.ext]`, sem credenciais, consulta, fragmento, barra ou `..` codificados.
 */
export function permittedFileUrl(raw: string, config: Pick<WahaWhatsAppConfig, 'baseUrl' | 'session'>, messageId: string): string | null {
  let url: URL, base: URL;
  try { url = new URL(raw); base = new URL(config.baseUrl); } catch { return null; }
  if (url.origin !== base.origin || url.username || url.password || url.search || url.hash) return null;
  const prefix = `${base.pathname.replace(/\/+$/, '')}/api/files/`;
  if (!url.pathname.startsWith(prefix)) return null;
  const segments = url.pathname.slice(prefix.length).split('/');
  if (segments.length !== 2) return null;
  let session: string, name: string;
  try { [session, name] = segments.map(decodeURIComponent); } catch { return null; }
  if ([session, name].some((part) => !part || part === '.' || part === '..' || /[\\/\u0000-\u001f\u007f]/.test(part))) return null;
  if (session !== config.session) return null;
  // O GOWS grava o arquivo só com o ID curto (`{fromMe}_{chat}_{ID}` → `{ID}.{ext}`); outros motores, com o ID completo.
  // Só esses dois nomes, desta mensagem, seguidos no máximo de uma extensão simples.
  const stems = [messageId, MESSAGE_KEY_ID.exec(messageId)?.[1]].filter((stem): stem is string => !!stem);
  if (!stems.some((stem) => name === stem || (name.startsWith(stem) && MEDIA_FILE_EXTENSION.test(name.slice(stem.length))))) return null;
  return url.href;
}
