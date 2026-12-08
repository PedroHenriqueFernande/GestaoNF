import { Injectable } from '@nestjs/common';
import { request } from 'node:https';
import { gzipSync, gunzipSync } from 'node:zlib';
import { environmentConfig, type NfseEnvironment } from './nfse-environments.js';
import { NFSE_MESSAGES } from './nfse-messages.js';

export type TransportFailureKind = 'CONNECTION' | 'CERTIFICATE' | 'UNCERTAIN';
export class NationalTransportError extends Error {
  constructor(message: string, readonly kind: TransportFailureKind = 'UNCERTAIN', readonly notSent = false) { super(message); }
}

// Alertas TLS com que o servidor recusa o certificado do cliente (Spec §7.2).
const CLIENT_CERTIFICATE_ALERTS = new Set(['ERR_SSL_TLSV13_ALERT_CERTIFICATE_REQUIRED', 'ERR_SSL_SSLV3_ALERT_BAD_CERTIFICATE', 'ERR_SSL_SSLV3_ALERT_CERTIFICATE_UNKNOWN']);

/**
 * Antes do secureConnect nada saiu do processo. Depois dele, só o alerta de certificado do cliente sem nenhum byte de resposta prova
 * que a SEFIN não processou (no TLS 1.3 a verificação do certificado do cliente acontece após o handshake). O resto é incerto.
 */
export function classifyTransportFailure(code: string | undefined, phase: { secureConnected: boolean; responseStarted: boolean }): { kind: TransportFailureKind; notSent: boolean } {
  const certificate = !!code && CLIENT_CERTIFICATE_ALERTS.has(code);
  if (!phase.secureConnected) return { kind: certificate ? 'CERTIFICATE' : 'CONNECTION', notSent: true };
  if (certificate && !phase.responseStarted) return { kind: 'CERTIFICATE', notSent: true };
  return { kind: 'UNCERTAIN', notSent: false };
}

/**
 * Event endpoints of the national API. The manual does not fix the JSON field names, so they are isolated here and must be
 * confirmed against the Swagger of the environment together with NFSE_CONTRACT_CONFIRMED before the first real transmission.
 */
export const EVENT_REQUEST_FIELD = 'pedidoRegistroEventoXmlGZipB64';
export const EVENT_RESPONSE_FIELD = 'eventoXmlGZipB64';
export const eventsPath = (accessKey: string) => `/nfse/${encodeURIComponent(accessKey)}/eventos`;
// GET /dps/{id} recebe só os 42 dígitos: com o prefixo "DPS" do atributo Id da SEFIN responde E2400 (verificado em 07/12/2026).
export const dpsLookupPath = (identifier: string) => `/dps/${encodeURIComponent(identifier.replace(/^DPS/, ''))}`;
// Swagger da Produção Restrita (07/12/2026): GET /nfse/{chaveAcesso}/eventos/{tipoEvento}/{numSeqEvento}.
// Eventos que ocorrem uma única vez, como o cancelamento, têm nSeqEvento = 001 (tiposEventos_v1.01.xsd).
export const eventLookupPath = (accessKey: string, eventType: string, sequence = 1) => `${eventsPath(accessKey)}/${encodeURIComponent(eventType)}/${sequence}`;
@Injectable()
export class NationalNfseClient {
  configuration(environment: NfseEnvironment) {
    const { baseUrl } = environmentConfig(environment);
    if (!baseUrl) throw new Error(environment === 'PRODUCTION' ? NFSE_MESSAGES.PRODUCTION_UNAVAILABLE : 'URL de homologação inválida. Somente o host oficial de Produção Restrita é permitido.');
    return baseUrl;
  }

  async call(environment: NfseEnvironment, method: 'GET' | 'POST', path: string, credential: { pfx: Buffer; passphrase: string }, xml?: string, bodyField = 'dpsXmlGZipB64', probe = false): Promise<{ status: number; body: Record<string, unknown> }> {
    // A read-only probe is how the URL and certificate get verified in the first place, so it does not require the environment to be enabled.
    if (!probe && (!environmentConfig(environment).available || process.env.NFSE_CONTRACT_CONFIRMED !== 'true')) throw new Error(environment === 'PRODUCTION' ? NFSE_MESSAGES.PRODUCTION_UNAVAILABLE : 'O envio em homologação precisa estar configurado e habilitado.');
    return transmit(new URL(`${this.configuration(environment)}${path}`), method, credential, xml, bodyField);
  }
}

/** Uma requisição HTTPS mTLS à URL já validada. Toda falha sai como NationalTransportError classificada (Spec §7.2). */
export function transmit(url: URL, method: 'GET' | 'POST', credential: { pfx: Buffer; passphrase: string }, xml?: string, bodyField = 'dpsXmlGZipB64'): Promise<{ status: number; body: Record<string, unknown> }> {
  const body = xml ? Buffer.from(JSON.stringify({ [bodyField]: gzipSync(Buffer.from(xml, 'utf8')).toString('base64') })) : undefined;
  const phase = { secureConnected: false, responseStarted: false };
  return new Promise((resolve, reject) => {
    const req = request(url, { method, pfx: credential.pfx, passphrase: credential.passphrase, minVersion: 'TLSv1.2', rejectUnauthorized: true, agent: false,
      headers: { Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json', 'Content-Length': body.length } : {}) } }, response => {
      phase.responseStarted = true;
      const chunks: Buffer[] = []; let bytes = 0;
      response.on('data', (chunk: Buffer) => { bytes += chunk.length; if (bytes > 3 * 1024 * 1024) req.destroy(new NationalTransportError('Resposta fiscal acima do limite.')); else chunks.push(chunk); });
      response.on('aborted', () => req.destroy(new NationalTransportError('Resposta fiscal interrompida.')));
      response.on('error', () => req.destroy(new NationalTransportError('Falha ao receber a resposta fiscal.')));
      response.on('end', () => {
        clearTimeout(timer);
        try {
          const text = Buffer.concat(chunks).toString('utf8');
          const parsed: unknown = text ? JSON.parse(text) : {};
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error();
          resolve({ status: response.statusCode ?? 0, body: parsed as Record<string, unknown> });
        } catch { reject(new NationalTransportError('O ambiente nacional retornou uma resposta que não pôde ser interpretada. Consulte o resultado antes de reenviar.')); }
      });
    });
    req.on('socket', socket => socket.once('secureConnect', () => { phase.secureConnected = true; }));
    const timer = setTimeout(() => req.destroy(new NationalTransportError('A comunicação fiscal excedeu o prazo. O resultado será consultado.')), 45000);
    req.setTimeout(10000, () => req.destroy(new NationalTransportError('A conexão fiscal excedeu o prazo.')));
    req.on('error', error => {
      clearTimeout(timer);
      const { kind, notSent } = classifyTransportFailure((error as NodeJS.ErrnoException).code, phase);
      const message = kind === 'CERTIFICATE' ? NFSE_MESSAGES.SEFIN_CERTIFICATE : kind === 'CONNECTION' ? NFSE_MESSAGES.SEFIN_CONNECTION
        : error instanceof NationalTransportError ? error.message : 'Falha na conexão com o ambiente nacional.';
      reject(new NationalTransportError(message, kind, notSent));
    });
    if (body) req.write(body);
    req.end();
  });
}

export function extractOfficialXml(body: Record<string, unknown>): string | null {
  const value = body.nfseXmlGZipB64;
  if (typeof value !== 'string') return null;
  if (value.length > 3 * 1024 * 1024 || !/^[a-zA-Z0-9+/]*={0,2}$/.test(value)) throw new Error('Documento fiscal compactado inválido.');
  return gunzipSync(Buffer.from(value, 'base64'), { maxOutputLength: 2 * 1024 * 1024 }).toString('utf8');
}

/** Reads the registered event from a response, either direct or as the first item of a list. */
export function extractEventXml(body: Record<string, unknown>): string | null {
  const direct = body[EVENT_RESPONSE_FIELD];
  const item = Array.isArray(body.eventos) ? body.eventos[0] as Record<string, unknown> | undefined : undefined;
  let value = typeof direct === 'string' ? direct : item?.[EVENT_RESPONSE_FIELD];
  // A consulta GET /nfse/{chave}/eventos/{tipo}/{seq} responde fora do Swagger (verificado em 07/12/2026):
  // eventos[0].arquivoXml traz o Base64 do texto Base64 do gzip. Decodifica a camada extra e segue o caminho comum.
  if (typeof value !== 'string' && typeof item?.arquivoXml === 'string') {
    if (item.arquivoXml.length > 4 * 1024 * 1024 || !/^[a-zA-Z0-9+/]*={0,2}$/.test(item.arquivoXml)) throw new Error('Evento fiscal compactado inválido.');
    value = Buffer.from(item.arquivoXml, 'base64').toString('ascii');
  }
  if (typeof value !== 'string') return null;
  if (value.length > 3 * 1024 * 1024 || !/^[a-zA-Z0-9+/]*={0,2}$/.test(value)) throw new Error('Evento fiscal compactado inválido.');
  return gunzipSync(Buffer.from(value, 'base64'), { maxOutputLength: 2 * 1024 * 1024 }).toString('utf8');
}

/** Case-insensitive lookup: the Swagger of the environment is the only authority on field names, so be tolerant. */
function field(source: Record<string, unknown>, ...names: string[]): unknown {
  const key = Object.keys(source).find(candidate => names.includes(candidate.toLowerCase()));
  return key === undefined ? undefined : source[key];
}
const text = (value: unknown) => typeof value === 'string' && value.trim() ? value.trim() : null;

function describeError(item: unknown): string {
  if (typeof item === 'string') return item.slice(0, 900);
  if (!item || typeof item !== 'object') return 'Erro fiscal não identificado.';
  const entry = item as Record<string, unknown>;
  const parts = [field(entry, 'codigo', 'code', 'cod'), field(entry, 'descricao', 'description', 'mensagem', 'message'), field(entry, 'complemento', 'detalhe', 'detail')].flatMap(value => text(value) ?? []);
  return (parts.length ? parts.join(' — ') : JSON.stringify(entry)).slice(0, 900);
}

/** Extracts the rejection reasons from a response body; null when the body carries none. */
export function nationalErrors(body: Record<string, unknown>) {
  const raw = field(body, 'erros', 'erro', 'errors', 'error');
  const list = Array.isArray(raw) ? raw : raw === undefined || raw === null ? [] : [raw];
  const lines = list.slice(0, 12).map(describeError);
  if (lines.length) return lines.join('\n');
  const generic = [field(body, 'title'), field(body, 'mensagem', 'message'), field(body, 'detail', 'detalhe')].flatMap(value => text(value) ?? []);
  return generic.length ? generic.join(' — ').slice(0, 900) : null;
}

/** Códigos das rejeições (ex.: E0014), em maiúsculas, para decidir o fluxo; o texto mostrado continua vindo de nationalErrors. */
export function nationalErrorCodes(body: Record<string, unknown>): string[] {
  const raw = field(body, 'erros', 'erro', 'errors', 'error');
  const list = Array.isArray(raw) ? raw : raw === undefined || raw === null ? [] : [raw];
  return list.flatMap(item => {
    if (typeof item === 'string') return /^\s*(E\d{4})\b/i.exec(item)?.[1].toUpperCase() ?? [];
    if (!item || typeof item !== 'object') return [];
    const code = text(field(item as Record<string, unknown>, 'codigo', 'code', 'cod'));
    return code ? [code.toUpperCase()] : [];
  });
}

/**
 * How to treat an HTTP answer to a transmission:
 * - REJECTED: the environment read the request and refused it on its merits (400/422 and other 4xx).
 * - NOT_PROCESSED: gateway-level refusal (401/403/404): wrong URL, certificate or permission. Nothing was processed, so it is safe to try again after fixing the setup.
 * - UNCERTAIN: anything that might have been processed (timeouts, conflicts, throttling, 5xx).
 */
export function classifyResponse(status: number): 'REJECTED' | 'NOT_PROCESSED' | 'UNCERTAIN' {
  if (status === 401 || status === 403 || status === 404) return 'NOT_PROCESSED';
  if (status === 408 || status === 409 || status === 429) return 'UNCERTAIN';
  return status >= 400 && status < 500 ? 'REJECTED' : 'UNCERTAIN';
}

export const rawBodySummary = (status: number, body: Record<string, unknown>) => `HTTP ${status}: ${JSON.stringify(body).slice(0, 600)}`;
