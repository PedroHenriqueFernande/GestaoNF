// backend/src/assistant/actions/action-summary.ts
import type { OutboundButton } from '../../whatsapp/meta-cloud.client.js';
import { bold } from '../nero-format.js';

export const ACTION_BUTTON_PREFIX = 'nero:';
const VERBS = ['confirm', 'correct', 'cancel'] as const;
export type ActionVerb = typeof VERBS[number];

/** Como o usuário decide uma proposta: botões (Meta) ou resposta escrita ao próprio resumo (WAHA). Nunca enquete. */
export type ConfirmationStyle = 'BUTTONS' | 'TEXT';

/**
 * Resumo determinístico: é exatamente o que será gravado. Nunca gerado pela IA. Em `TEXT` o resumo é a própria pergunta e o
 * usuário responde escrevendo ("sim", "não", "mete bronca"): é este texto que fica no histórico, na memória do modelo e em `summaryText`.
 */
export function buildSummary(companyName: string, lines: string[], ttlMinutes: number, style: ConfirmationStyle = 'BUTTONS') {
  const closing = style === 'TEXT'
    ? `Responda *sim* para gravar ou me diga o que mudar. Vale por ${ttlMinutes} minutos.`
    : `Toque em *Confirmar* para gravar. Vale por ${ttlMinutes} minutos.`;
  return [`Posso gravar na ${bold(companyName)}?`, '', ...lines.map((line, index) => `${index + 1}. ${line}`), '', closing].join('\n');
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
