// backend/src/assistant/actions/waha-action-command.ts
import { createHash } from 'node:crypto';

export const WAHA_VERBS = ['CONFIRMAR', 'CORRIGIR', 'CANCELAR'] as const;
export type WahaVerb = typeof WAHA_VERBS[number];
export type ParsedWahaCommand = { verb: WahaVerb; reference: string };
/**
 * Comando com código (verbo e hash, nunca a referência em claro) guardado na entrada WAHA. O Nero não gera mais códigos
 * (a confirmação é por resposta escrita); um comando recebido só encontra propostas antigas, já vencidas.
 */
export type StoredWahaCommand = { kind: 'REFERENCE'; verb: WahaVerb; hash: string };
/** Texto de histórico de um comando válido (sem a referência). */
export const WAHA_COMMAND_HISTORY_REFERENCE = '[referência]';

// Sem a flag `u`: no modo não Unicode, `i` nunca casa um caractere não ASCII com um ASCII (ex.: "ſ" não vira "S").
const COMMAND = /^(CONFIRMAR|CORRIGIR|CANCELAR)[ \t]+([0-9ABCDEFGHJKMNPQRSTVWXYZ]{10})$/i;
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
  const { source, command } = payload as { source?: unknown; command?: { verb?: unknown; hash?: unknown } | null };
  if (source !== 'WAHA') return null;
  if (!command || typeof command !== 'object') return null;
  const { verb, hash } = command;
  if (!WAHA_VERBS.includes(verb as WahaVerb) || typeof hash !== 'string' || !/^[0-9a-f]{64}$/.test(hash)) return null;
  return { kind: 'REFERENCE', verb: verb as WahaVerb, hash };
}

const CONFIRM_WORDS = [
  'sim', 's', 'ss', 'sim sim', 'yes', 'ok', 'okay', 'ok pode', 'ok pode gravar', 'pode', 'pode sim', 'sim pode', 'pode ser', 'confirmar', 'confirmo', 'confirma',
  'confirmado', 'sim confirmo', 'grava', 'gravar', 'grava ai', 'pode gravar', 'pode gravar sim', 'sim pode gravar', 'pode confirmar', 'pode lancar', 'lanca', 'lanca ai',
  'pode salvar', 'salva', 'pode seguir', 'segue', 'pode prosseguir', 'prossiga', 'pode mandar', 'manda', 'manda ver', 'manda bala', 'mete bronca', 'mete ficha',
  'bora', 'bora la', 'vamos', 'vamo', 'vai', 'claro', 'claro que sim', 'com certeza', 'certeza', 'positivo', 'isso', 'isso mesmo', 'isso ai', 'exato', 'certo',
  'ta certo', 'esta certo', 'tudo certo', 'correto', 'perfeito', 'beleza', 'blz', 'fechado', 'fechou', 'show', 'top', 'otimo', 'tranquilo', 'aham', 'uhum',
  'sim por favor', 'sim pfv', 'por favor',
];
const CANCEL_WORDS = [
  'cancelar', 'cancela', 'cancela ai', 'cancelo', 'nao', 'n', 'no', 'nao nao', 'nao grava', 'nao pode', 'nao quero', 'nao precisa', 'agora nao', 'melhor nao',
  'negativo', 'nem', 'deixa', 'deixa pra la', 'deixa quieto', 'esquece', 'esquece isso', 'para', 'pare',
];
const CORRECT_WORDS = ['corrigir', 'corrige', 'corrige ai', 'quero corrigir', 'mudar', 'muda', 'quero mudar', 'alterar', 'altera', 'quero alterar', 'errado', 'ta errado', 'esta errado', 'nao esta certo', 'nao ta certo'];
const TYPED_DECISIONS = new Map<string, WahaVerb>([
  ...CONFIRM_WORDS.map((text) => [text, 'CONFIRMAR'] as const),
  ...CANCEL_WORDS.map((text) => [text, 'CANCELAR'] as const),
  ...CORRECT_WORDS.map((text) => [text, 'CORRIGIR'] as const),
]);
// Pontuação final, polegar, "feito", mão em oração, "ok" e variações de tom de pele/seletor de emoji.
const TRAILING = /(?:\s|[.!]|\u{1F44D}|✅|✔|\u{1F44C}|\u{1F64F}|\u{FE0F}|[\u{1F3FB}-\u{1F3FF}])+$/u;

/**
 * Vocabulário fechado da resposta digitada (primeira camada, sem custo). Fora dele: `null`, e a resposta curta pode ir ao
 * classificador (`DecisionClassifier`). Nunca interpreta frases.
 */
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

/** Decisão da rajada inteira (Spec Correções D1 e D2a). */
export type BurstDecision = { kind: 'VERB'; verb: WahaVerb } | { kind: 'CONFLICT' };

/**
 * Todas as mensagens no vocabulário fechado: mesmo verbo dá VERB; verbos diferentes dão CONFLICT. Alguma mensagem fora dele
 * (ou lista vazia): null, e a rajada segue para o classificador ou para o modelo.
 */
export function burstDecision(texts: string[]): BurstDecision | null {
  if (!texts.length) return null;
  const verbs = texts.map((text) => typedDecision(text));
  if (verbs.some((verb) => verb === null)) return null;
  const [first] = verbs;
  return verbs.every((verb) => verb === first) ? { kind: 'VERB', verb: first! } : { kind: 'CONFLICT' };
}

/** Citação combinada da rajada (D3b): nenhuma dá undefined; todas iguais e utilizáveis dão o ID; divergentes ou alguma null dão null. */
export function burstQuote(quotes: Array<string | null | undefined>): string | null | undefined {
  const present = quotes.filter((quote) => quote !== undefined);
  if (!present.length) return undefined;
  if (present.some((quote) => quote === null)) return null;
  return new Set(present).size === 1 ? present[0] : null;
}
