// backend/src/assistant/actions/waha-action-command.ts
import { createHash, randomInt } from 'node:crypto';

/** Crockford Base32 (sem I, L, O, U): dez caracteres uniformes dão 50 bits por referência. */
export const WAHA_REFERENCE_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
export const WAHA_REFERENCE_LENGTH = 10;
export const WAHA_VERBS = ['CONFIRMAR', 'CORRIGIR', 'CANCELAR'] as const;
export type WahaVerb = typeof WAHA_VERBS[number];
/** Enquete que apresenta a proposta (opção única). Os rótulos são exatamente o que o WhatsApp devolve no voto. */
export const WAHA_PROPOSAL_POLL = { name: 'Posso gravar?', options: ['Confirmar', 'Corrigir', 'Cancelar'] } as const;
const POLL_VERBS = new Map<string, WahaVerb>([['Confirmar', 'CONFIRMAR'], ['Corrigir', 'CORRIGIR'], ['Cancelar', 'CANCELAR']]);
/** Rótulo exato devolvido pelo WhatsApp; nada de normalizar caixa ou acento. */
export const pollOptionVerb = (label: string): WahaVerb | null => POLL_VERBS.get(label) ?? null;
/** `messageType` da entrada que representa um voto (ou a falha de leitura dele). */
export const WAHA_POLL_VOTE_TYPE = 'poll_vote';
export type ParsedWahaCommand = { verb: WahaVerb; reference: string };
/**
 * O que a entrada WAHA guarda de uma decisão: o comando com código (verbo e hash, nunca a referência em claro), o voto na
 * enquete (verbo e enquete) ou a falha de leitura do voto.
 */
export type StoredWahaCommand =
  | { kind: 'REFERENCE'; verb: WahaVerb; hash: string }
  | { kind: 'POLL_VOTE'; verb: WahaVerb; pollMessageId: string }
  | { kind: 'POLL_VOTE_FAILED'; pollMessageId: string };
/** Texto de histórico de um comando válido (sem a referência). */
export const WAHA_COMMAND_HISTORY_REFERENCE = '[referência]';

/** Cada caractere vem de `randomInt(32)`: sem viés de módulo. `pick` só existe para os testes do gerador. */
export const newWahaActionReference = (pick: (max: number) => number = randomInt) =>
  Array.from({ length: WAHA_REFERENCE_LENGTH }, () => WAHA_REFERENCE_ALPHABET[pick(WAHA_REFERENCE_ALPHABET.length)]).join('');

// Sem a flag `u`: no modo não Unicode, `i` nunca casa um caractere não ASCII com um ASCII (ex.: "ſ" não vira "S").
const COMMAND = /^(CONFIRMAR|CORRIGIR|CANCELAR)[ \t]+([0-9ABCDEFGHJKMNPQRSTVWXYZ]{10})$/i;
const BARE_CONTROL = /^(?:CONFIRMAR|CORRIGIR|CANCELAR)(?:[ \t]+\S+)?$/i;
const EMBEDDED = /\b(CONFIRMAR|CORRIGIR|CANCELAR)([ \t]+)[0-9ABCDEFGHJKMNPQRSTVWXYZ]{10}\b/gi;
const PRINTABLE_ASCII = /^[\x20-\x7e\t\r\n]*$/;

/**
 * Comando exato no corpo original de uma mensagem de texto: a mensagem inteira é o verbo e a referência. Tolera só espaços
 * externos e caixa; não troca nem completa caracteres. Texto com comentário, citação, legenda ou várias linhas não casa.
 */
export function parseWahaCommand(text: string | null | undefined): ParsedWahaCommand | null {
  if (typeof text !== 'string') return null;
  const trimmed = text.trim();
  if (!PRINTABLE_ASCII.test(trimmed)) return null;
  const match = COMMAND.exec(trimmed);
  return match ? { verb: match[1].toUpperCase() as WahaVerb, reference: match[2].toUpperCase() } : null;
}

/** Verbo de controle sem referência válida (ou com um único complemento inválido): recusa segura quando há proposta. */
export function isBareWahaControl(text: string | null | undefined): boolean {
  if (typeof text !== 'string') return false;
  const trimmed = text.trim();
  return PRINTABLE_ASCII.test(trimmed) && BARE_CONTROL.test(trimmed) && parseWahaCommand(trimmed) === null;
}

/** O hash separa o domínio: o mesmo texto em outro uso nunca produz o mesmo valor. */
export const hashWahaReference = (reference: string) => createHash('sha256').update(`nero-waha-action:${reference.toUpperCase()}`).digest('hex');

/** Referência solta em texto livre (não é comando): nunca chega ao histórico nem ao modelo em claro. */
export const maskWahaReferences = (text: string) => text.replace(EMBEDDED, `$1$2${WAHA_COMMAND_HISTORY_REFERENCE}`);

// Token solto: dez caracteres do alfabeto, sem vizinhos alfanuméricos. Só vira máscara se o hash coincidir com uma proposta.
const LOOSE_TOKEN = /(?<![0-9A-Za-z])[0-9ABCDEFGHJKMNPQRSTVWXYZ]{10}(?![0-9A-Za-z])/gi;
const MAX_LOOSE_CANDIDATES = 50;

/** Candidatos a referência solta (em maiúsculas, sem repetição) para conferir contra os hashes das propostas. */
export function looseReferenceCandidates(text: string): string[] {
  return [...new Set([...text.matchAll(LOOSE_TOKEN)].map((match) => match[0].toUpperCase()))].slice(0, MAX_LOOSE_CANDIDATES);
}

/** Troca por `[referência]` os tokens soltos que o chamador confirmou serem referências de proposta. */
export const maskLooseReferences = (text: string, isReference: (token: string) => boolean) =>
  text.replace(LOOSE_TOKEN, (token) => isReference(token.toUpperCase()) ? WAHA_COMMAND_HISTORY_REFERENCE : token);

/** Forma de histórico de um comando válido, sem a referência. */
export const wahaCommandHistoryText = (verb: WahaVerb) => `${verb} ${WAHA_COMMAND_HISTORY_REFERENCE}`;

/** Lê a decisão guardada no payload tipado da entrada WAHA. Qualquer outra forma (inclusive Meta) é ignorada. */
export function storedWahaCommand(payload: unknown): StoredWahaCommand | null {
  if (!payload || typeof payload !== 'object') return null;
  const { source, command, vote } = payload as { source?: unknown; command?: { verb?: unknown; hash?: unknown } | null; vote?: { pollMessageId?: unknown; verb?: unknown; failed?: unknown } | null };
  if (source !== 'WAHA') return null;
  if (vote && typeof vote === 'object' && typeof vote.pollMessageId === 'string' && vote.pollMessageId) {
    if (vote.failed === true) return { kind: 'POLL_VOTE_FAILED', pollMessageId: vote.pollMessageId };
    return WAHA_VERBS.includes(vote.verb as WahaVerb) ? { kind: 'POLL_VOTE', verb: vote.verb as WahaVerb, pollMessageId: vote.pollMessageId } : null;
  }
  if (!command || typeof command !== 'object') return null;
  const { verb, hash } = command;
  if (!WAHA_VERBS.includes(verb as WahaVerb) || typeof hash !== 'string' || !/^[0-9a-f]{64}$/.test(hash)) return null;
  return { kind: 'REFERENCE', verb: verb as WahaVerb, hash };
}

const TYPED_DECISIONS = new Map<string, WahaVerb>([
  ...['sim', 'ok', 'pode', 'confirmar', 'confirmo', 'confirma', 'grava', 'gravar', 'pode gravar', 'pode confirmar', 'pode lancar', 'pode salvar', 'sim pode gravar'].map((text) => [text, 'CONFIRMAR'] as const),
  ...['cancelar', 'cancela', 'cancelo', 'nao', 'nao grava', 'deixa pra la', 'esquece'].map((text) => [text, 'CANCELAR'] as const),
  ...['corrigir', 'corrige', 'quero corrigir'].map((text) => [text, 'CORRIGIR'] as const),
]);
// Pontuação final, polegar, "feito", mão em oração, "ok" e variações de tom de pele/seletor de emoji.
const TRAILING = /(?:\s|[.!]|\u{1F44D}|✅|✔|\u{1F44C}|\u{1F64F}|\u{FE0F}|[\u{1F3FB}-\u{1F3FF}])+$/u;

/** Vocabulário fechado da resposta digitada. Fora dele: `null` (vai ao modelo). Nunca interpreta frases. */
export function typedDecision(text: string | null | undefined): WahaVerb | null {
  if (typeof text !== 'string' || text.length > 40) return null;
  const normalized = text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase()
    .replace(TRAILING, '').replace(/[,;]/g, ' ').replace(/\s+/g, ' ').trim();
  return TYPED_DECISIONS.get(normalized) ?? null;
}

/** Citação guardada na entrada WAHA: `undefined` = sem citação; `null` = citação sem ID utilizável. */
export function storedQuote(payload: unknown): string | null | undefined {
  const quote = (payload as { quote?: { messageId?: unknown } } | null)?.quote;
  if (!quote || typeof quote !== 'object') return undefined;
  return typeof quote.messageId === 'string' ? quote.messageId : null;
}

/** Abertura do recurso final: a enquete não funcionou e o usuário decide por comando com código. */
export const WAHA_CODE_FALLBACK_INTRO = 'A enquete não funcionou por aqui. Para decidir, envie só um destes comandos:';

/** Texto enviado ao usuário com os três comandos da proposta. A referência só existe aqui e no hash. */
export function wahaCommandLines(reference: string) {
  return WAHA_VERBS.map((verb) => `${verb} ${reference}`).join('\n');
}
