// backend/src/assistant/actions/action-summary.ts
import type { OutboundButton } from '../../whatsapp/meta-cloud.client.js';
import { bold } from '../nero-format.js';

export const ACTION_BUTTON_PREFIX = 'nero:';
const VERBS = ['confirm', 'correct', 'cancel'] as const;
export type ActionVerb = typeof VERBS[number];

/** Como o usuário decide uma proposta: botões (Meta) ou resposta escrita ao próprio resumo (WAHA). Nunca enquete. */
export type ConfirmationStyle = 'BUTTONS' | 'TEXT';

/**
 * Pergunta que abre o resumo (Spec Nero NFS-e RN20 e D16, adaptadas à confirmação por texto): lista fechada. Com operação fiscal no
 * lote ela diz o efeito irreversível ("Emitir nota de homologação?"); sem, fica a de hoje. O usuário responde a ela ("sim").
 */
export const PROPOSAL_QUESTIONS = [
  'Posso gravar?',
  'Emitir nota?', 'Emitir nota de homologação?', 'Emitir notas?', 'Emitir notas de homologação?',
  'Substituir nota?', 'Substituir nota de homologação?',
  'Cancelar nota?', 'Cancelar nota de homologação?', 'Cancelar notas?', 'Cancelar notas de homologação?',
] as const;
export type ProposalQuestion = typeof PROPOSAL_QUESTIONS[number];

/**
 * Resumo determinístico: é exatamente o que será gravado. Nunca gerado pela IA. Em `TEXT` o resumo é a própria pergunta e o
 * usuário responde escrevendo ("sim", "não", "mete bronca"): é este texto que fica no histórico, na memória do modelo e em `summaryText`.
 */
export function buildSummary(companyName: string, lines: string[], ttlMinutes: number, style: ConfirmationStyle = 'BUTTONS', question: ProposalQuestion = 'Posso gravar?') {
  const closing = style === 'TEXT'
    ? `Responda *sim* para gravar ou me diga o que mudar. Vale por ${ttlMinutes} minutos.`
    : `Toque em *Confirmar* para gravar. Vale por ${ttlMinutes} minutos.`;
  return [`${question.slice(0, -1)} na ${bold(companyName)}?`, '', ...lines.map((line, index) => `${index + 1}. ${line}`), '', closing].join('\n');
}

export function actionButtons(actionId: string): OutboundButton[] {
  return [
    { id: `${ACTION_BUTTON_PREFIX}confirm:${actionId}`, title: 'Confirmar' },
    { id: `${ACTION_BUTTON_PREFIX}correct:${actionId}`, title: 'Corrigir' },
    { id: `${ACTION_BUTTON_PREFIX}cancel:${actionId}`, title: 'Cancelar' },
  ];
}

export function parseActionButton(id: string | null): { verb: ActionVerb; actionId: string } | null {
  const match = id?.match(/^nero:(confirm|correct|cancel):([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i);
  return match ? { verb: match[1] as ActionVerb, actionId: match[2] } : null;
}
