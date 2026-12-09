// Regras de composição do lote fiscal e pergunta da proposta (Spec Nero NFS-e D15, RN15 a RN20). Funções puras.
import type { ProposalQuestion } from '../actions/action-summary.js';
import { NFSE_TEXT } from '../nfse-texts.js';
import { orderNumber } from './sale-support.js';
import type { OperationResult } from './types.js';

type Proposed = { tool: string; args: Record<string, unknown> };
/** Número do pedido pelo mesmo schema das ferramentas ("12345", "#12345", "pedido 12345"); `$ref` ou outro formato: null. */
const orderOf = (args: Record<string, unknown>) => {
  const parsed = orderNumber.safeParse(args.numero_pedido);
  return parsed.success ? parsed.data : null;
};
const indexes = (operations: Proposed[], tool: string) => operations.flatMap((operation, index) => operation.tool === tool ? [index] : []);

/** RN15 a RN17: verificadas antes do ensaio e de novo na confirmação. Devolve o texto da violação (M13a a M13c) ou null. */
export function fiscalBatchViolation(operations: Proposed[]): string | null {
  const emits = indexes(operations, 'emitir_nfse');
  const corrections = indexes(operations, 'corrigir_nfse');
  const cancels = indexes(operations, 'cancelar_nfse');
  if (cancels.length && (emits.length || corrections.length)) return NFSE_TEXT.cancelAlone;
  if (emits.length > 1 || corrections.length > 1) return NFSE_TEXT.oneEmission;
  if (corrections.length) {
    const [correction] = corrections;
    const [emit] = emits;
    const order = orderOf(operations[correction].args);
    if (emit === undefined || emit < correction || !order || orderOf(operations[emit].args) !== order) return NFSE_TEXT.correctionNeedsEmission;
  }
  return null;
}

/** RN18: todas as operações fiscais do lote no mesmo ambiente, conferido depois do ensaio (M13d). */
export function environmentViolation(results: readonly OperationResult[]): string | null {
  return new Set(results.flatMap((result) => result.fiscal ? [result.fiscal.environment] : [])).size > 1 ? NFSE_TEXT.oneEnvironment : null;
}

/** RN20: a pergunta segue a operação fiscal do lote (efeito irreversível); sem ela, "Posso gravar?". */
export function proposalQuestion(results: readonly OperationResult[]): ProposalQuestion {
  const fiscal = results.flatMap((result) => result.fiscal ? [result.fiscal] : []);
  if (!fiscal.length) return 'Posso gravar?';
  const cancels = fiscal.filter((item) => item.kind === 'CANCELLATION').length;
  const base = cancels ? (cancels > 1 ? 'Cancelar notas' : 'Cancelar nota')
    : fiscal.some((item) => item.kind === 'SUBSTITUTION') ? 'Substituir nota'
    : (fiscal.find((item) => item.kind === 'ISSUE')?.notes ?? 1) > 1 ? 'Emitir notas' : 'Emitir nota';
  return `${base}${fiscal[0].environment === 'HOMOLOGATION' ? ' de homologação' : ''}?` as ProposalQuestion;
}
