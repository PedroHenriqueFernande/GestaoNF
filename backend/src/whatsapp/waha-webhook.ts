import { createHmac, timingSafeEqual } from 'node:crypto';
import { hashWahaReference, maskWahaReferences, parseWahaCommand, pollOptionVerb, wahaCommandHistoryText, WAHA_POLL_VOTE_TYPE, type WahaVerb } from '../assistant/actions/waha-action-command.js';
import { MAX_PROVIDER_MESSAGE_ID } from './whatsapp.schemas.js';

export const WAHA_WEBHOOK_PATH = 'integrations/whatsapp/waha/webhook';
export const WAHA_WEBHOOK_ROUTE = `/${WAHA_WEBHOOK_PATH}`;
/** Limite do corpo bruto: o HMAC cobre todos os bytes, então o limite vale antes de qualquer interpretação. */
export const WAHA_WEBHOOK_BODY_LIMIT = 256 * 1024;
const MAX_TEXT_LENGTH = 65_536;
const FUTURE_SKEW_MS = 5 * 60_000;
const MAX_SECONDS = 4_000_000_000;
const POLL_EVENTS = new Set(['poll.vote', 'poll.vote.failed']);
const MAX_SELECTED = 12;
const MAX_OPTION_LENGTH = 100;
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/;

/** HMAC-SHA512 do corpo exatamente como recebido. Nunca recalcular a partir de JSON reconstruído. */
export function hasValidWahaHmac(
  body: Buffer | undefined, signature: string | undefined,
  algorithm: string | undefined, secret: string,
) {
  if (!body || algorithm?.toLowerCase() !== 'sha512' ||
      !signature || !/^[a-f0-9]{128}$/i.test(signature)) return false;
  const expected = createHmac('sha512', secret).update(body).digest();
  return timingSafeEqual(expected, Buffer.from(signature, 'hex'));
}

export type WahaAckStatus = 'ERROR' | 'PENDING' | 'SERVER' | 'DEVICE' | 'READ' | 'PLAYED';
const ACK_STATUS: Record<number, WahaAckStatus> = { [-1]: 'ERROR', 0: 'PENDING', 1: 'SERVER', 2: 'DEVICE', 3: 'READ', 4: 'PLAYED' };

/** Mensagem recebida, só com campos tipados (nunca `_data`, base64, QR, URL de mídia ou corpo citado). */
export type WahaIncomingMessage = {
  providerMessageId: string;
  /** `POLL_VOTE`: voto (ou falha de leitura do voto) numa enquete nossa; `MESSAGE`: o resto. */
  eventType: 'MESSAGE' | 'POLL_VOTE';
  chatId: string;
  occurredAt: Date;
  messageType: string;
  text: string | null;
  payload: Record<string, unknown>;
};

export type WahaAck = { providerMessageId: string; ack: number; status: WahaAckStatus; occurredAt: Date };

export type IgnoredReason = 'SESSION' | 'EVENT_TYPE' | 'SESSION_STATUS' | 'FROM_ME' | 'NOT_DIRECT_CHAT' | 'BEFORE_ACTIVATION'
  | 'POLL_NOT_OURS' | 'POLL_UNVOTE' | 'POLL_OPTION';
export type WahaDecision =
  | { kind: 'MESSAGE'; message: WahaIncomingMessage }
  | { kind: 'ACK'; ack: WahaAck }
  | { kind: 'IGNORED'; reason: IgnoredReason }
  | { kind: 'INVALID'; status: 400 | 403; code: string };

export type WahaEventContext = { session: string; accountId: string; activatedAt: Date; now?: Date };

/** Chat individual (`@c.us` ou `@lid`), só dígitos. Sufixo de dispositivo, grupo, status, lista e canal ficam de fora. */
export const isDirectChat = (value: unknown): value is string => typeof value === 'string' && /^[0-9]{5,30}@(?:c\.us|lid)$/.test(value);

export type DirectChat = { kind: 'PHONE'; chatId: string; phone: string } | { kind: 'LID'; chatId: string; lid: string };

/** Forma canônica do chat: `@c.us` precisa ser telefone internacional (8 a 15 dígitos); `@lid` é só o endereço opaco. */
export function parseDirectChat(value: unknown): DirectChat | null {
  if (typeof value !== 'string') return null;
  const phone = /^([1-9][0-9]{7,14})@c\.us$/.exec(value);
  if (phone) return { kind: 'PHONE', chatId: value, phone: phone[1] };
  return /^[0-9]{5,30}@lid$/.test(value) ? { kind: 'LID', chatId: value, lid: value } : null;
}

const object = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
const invalid = (code: string, status: 400 | 403 = 400): WahaDecision => ({ kind: 'INVALID', status, code });
const ignored = (reason: IgnoredReason): WahaDecision => ({ kind: 'IGNORED', reason });

const validMessageId = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= MAX_PROVIDER_MESSAGE_ID && !CONTROL_CHARACTERS.test(value);

function mediaType(mimetype: string) {
  const base = mimetype.split(';')[0].trim().toLowerCase();
  if (base.startsWith('audio/')) return 'audio';
  if (base.startsWith('image/')) return 'image';
  if (base === 'application/pdf') return 'document';
  return 'unsupported';
}

function normalizeMessage(payload: Record<string, unknown>, context: WahaEventContext, now: number): WahaDecision {
  if (typeof payload.fromMe !== 'boolean') return invalid('FROM_ME');
  if (payload.fromMe) return ignored('FROM_ME');
  if (!isDirectChat(payload.from)) return ignored('NOT_DIRECT_CHAT');
  if (!validMessageId(payload.id)) return invalid('MESSAGE_ID');
  const seconds = payload.timestamp;
  if (typeof seconds !== 'number' || !Number.isInteger(seconds) || seconds <= 0 || seconds > MAX_SECONDS || seconds * 1000 > now + FUTURE_SKEW_MS) return invalid('TIMESTAMP');
  if (payload.body !== undefined && payload.body !== null && (typeof payload.body !== 'string' || payload.body.length > MAX_TEXT_LENGTH)) return invalid('BODY');
  const hasMedia = payload.hasMedia === undefined || payload.hasMedia === null ? false : payload.hasMedia;
  if (typeof hasMedia !== 'boolean') return invalid('HAS_MEDIA');
  const occurredAt = new Date(seconds * 1000);
  if (occurredAt.getTime() <= context.activatedAt.getTime()) return ignored('BEFORE_ACTIVATION');

  let text = typeof payload.body === 'string' && payload.body !== '' ? payload.body : null;
  const typed: Record<string, unknown> = { source: 'WAHA', event: 'message', id: payload.id, chatId: payload.from, timestamp: seconds, hasMedia };
  let messageType = 'text';
  // Comando de controle de uma proposta: só o corpo original de uma mensagem de texto direta, sem mídia. A entrada guarda o
  // verbo e o hash, com texto de histórico sem a referência. Qualquer referência solta no texto livre ou na legenda é mascarada.
  const command = !hasMedia ? parseWahaCommand(text) : null;
  if (command) {
    typed.command = { verb: command.verb, hash: hashWahaReference(command.reference) };
    text = wahaCommandHistoryText(command.verb);
  } else if (text) text = maskWahaReferences(text);
  if (hasMedia) {
    const media = object(payload.media);
    const mimetype = typeof media?.mimetype === 'string' && media.mimetype.length <= 120 ? media.mimetype : null;
    const filename = typeof media?.filename === 'string' && media.filename.length <= 255 ? media.filename : null;
    typed.media = { mimetype, filename };
    messageType = mimetype ? mediaType(mimetype) : 'unsupported';
  }
  // Só o ID da mensagem citada (nunca o corpo): serve para ligar uma resposta digitada a uma proposta.
  const reply = object(payload.replyTo);
  if (reply) typed.quote = { messageId: validMessageId(reply.id) ? reply.id : null };
  return { kind: 'MESSAGE', message: { providerMessageId: payload.id, eventType: 'MESSAGE', chatId: payload.from, occurredAt, messageType, text, payload: typed } };
}

/** O WAHA documenta segundos, às vezes milissegundos: abaixo de 1e11 são segundos. */
function voteTimestampMs(value: unknown, now: number): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return null;
  const ms = value >= 100_000_000_000 ? Math.trunc(value) : Math.trunc(value * 1000);
  return ms > now + FUTURE_SKEW_MS ? null : ms;
}

/** Voto numa enquete do próprio número, em chat direto. Guarda só a enquete e o verbo (nunca o texto das opções). */
function normalizeVote(event: 'poll.vote' | 'poll.vote.failed', payload: Record<string, unknown>, context: WahaEventContext, now: number): WahaDecision {
  const vote = object(payload.vote), poll = object(payload.poll);
  if (!vote || !poll) return invalid('PAYLOAD');
  if (poll.fromMe !== true) return ignored('POLL_NOT_OURS');
  if (vote.fromMe !== false) return ignored('FROM_ME');
  if (!isDirectChat(vote.from)) return ignored('NOT_DIRECT_CHAT');
  if (!validMessageId(vote.id) || !validMessageId(poll.id)) return invalid('MESSAGE_ID');
  const at = voteTimestampMs(vote.timestamp, now);
  if (at === null) return invalid('TIMESTAMP');
  if (at <= context.activatedAt.getTime()) return ignored('BEFORE_ACTIVATION');
  const selected = vote.selectedOptions;
  if (!Array.isArray(selected) || selected.length > MAX_SELECTED || selected.some((option) => typeof option !== 'string' || option.length > MAX_OPTION_LENGTH)) return invalid('SELECTED_OPTIONS');
  const failed = event === 'poll.vote.failed';
  let verb: WahaVerb | null = null;
  if (!failed) {
    if (selected.length === 0) return ignored('POLL_UNVOTE');
    verb = selected.length === 1 ? pollOptionVerb(selected[0] as string) : null;
    if (!verb) return ignored('POLL_OPTION');
  }
  const providerMessageId = `${failed ? 'vote-failed' : 'vote'}:${vote.id}:${at}`;
  if (providerMessageId.length > MAX_PROVIDER_MESSAGE_ID) return invalid('MESSAGE_ID');
  return { kind: 'MESSAGE', message: {
    providerMessageId, chatId: vote.from, occurredAt: new Date(at), eventType: 'POLL_VOTE', messageType: WAHA_POLL_VOTE_TYPE, text: null,
    payload: { source: 'WAHA', event, chatId: vote.from, timestamp: at, vote: { pollMessageId: poll.id, verb, failed } },
  } };
}

function normalizeAck(payload: Record<string, unknown>, envelope: Record<string, unknown>, now: number): WahaDecision {
  if (typeof payload.fromMe !== 'boolean') return invalid('FROM_ME');
  // Só o ACK de uma saída do próprio número é evidência de entrega.
  if (!payload.fromMe) return ignored('FROM_ME');
  if (!isDirectChat(payload.from)) return ignored('NOT_DIRECT_CHAT');
  if (!validMessageId(payload.id)) return invalid('MESSAGE_ID');
  const ack = payload.ack;
  const status = typeof ack === 'number' && Number.isInteger(ack) ? ACK_STATUS[ack] : undefined;
  if (!status || typeof ack !== 'number') return invalid('ACK');
  const stamp = envelope.timestamp;
  // O timestamp do envelope é de estado (milissegundos). Sem ele, vale o horário de recebimento.
  if (stamp !== undefined && stamp !== null && (typeof stamp !== 'number' || !Number.isFinite(stamp) || stamp <= 0 || stamp > now + FUTURE_SKEW_MS)) return invalid('TIMESTAMP');
  const occurredAt = new Date(typeof stamp === 'number' ? stamp : now);
  return { kind: 'ACK', ack: { providerMessageId: payload.id, ack, status, occurredAt } };
}

/**
 * Interpreta um envelope já autenticado. Sessão fora da configuração é ignorada; conta ou motor errados na nossa
 * sessão são recusados, pois nenhum turno pode nascer de uma identidade que não confere.
 */
export function normalizeWahaEvent(body: unknown, context: WahaEventContext): WahaDecision {
  const envelope = object(body);
  if (!envelope || typeof envelope.event !== 'string' || typeof envelope.session !== 'string') return invalid('ENVELOPE');
  if (envelope.session !== context.session) return ignored('SESSION');
  if (envelope.event === 'session.status') return ignored('SESSION_STATUS');
  if (envelope.event !== 'message' && envelope.event !== 'message.ack' && !POLL_EVENTS.has(envelope.event)) return ignored('EVENT_TYPE');
  if (envelope.engine !== 'GOWS') return invalid('ENGINE', 403);
  if (object(envelope.me)?.id !== context.accountId) return invalid('ACCOUNT', 403);
  const payload = object(envelope.payload);
  if (!payload) return invalid('PAYLOAD');
  const now = (context.now ?? new Date()).getTime();
  if (POLL_EVENTS.has(envelope.event)) return normalizeVote(envelope.event as 'poll.vote' | 'poll.vote.failed', payload, context, now);
  return envelope.event === 'message' ? normalizeMessage(payload, context, now) : normalizeAck(payload, envelope, now);
}
