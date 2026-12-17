import { FATOR_R_THRESHOLD_PERCENT, SIMPLES_ANNEX_III, SIMPLES_ANNEX_V } from './simples-tables';

export type FatorRInput = { revenueCents: bigint; payrollCents: bigint; months: number };
export type FatorRResult =
  | { status: 'NO_REVENUE' }
  | { status: 'OVER_LIMIT'; ratioHundredths: number; annex: 'III' | 'V'; nearThreshold: boolean }
  | { status: 'OK'; ratioHundredths: number; annex: 'III' | 'V'; nearThreshold: boolean; bracket: number; effectiveHundredths: number };

/** Divisão inteira com arredondamento de metade para cima (valores não negativos). */
const halfUp = (num: bigint, den: bigint) => (2n * num + den) / (2n * den);

/**
 * Fator R = folha ÷ receita (os meses se cancelam); a faixa usa RBT12 = receita ÷ meses × 12
 * (LC 123, art. 18, §2º, §5-J, §5-M, §24). Só aritmética inteira, sem ponto flutuante (Spec Anexo IV §10).
 */
export function calculateFatorR({ revenueCents, payrollCents, months }: FatorRInput): FatorRResult {
  if (revenueCents <= 0n) return { status: 'NO_REVENUE' };
  const monthCount = BigInt(months);
  // Truncado, nunca arredondado para cima: 27,995% aparece como 27,99% e não como 28,00%, que sugeriria o Anexo III. O anexo e o aviso vêm da comparação exata abaixo.
  const ratioHundredths = Number((payrollCents * 10000n) / revenueCents);
  const annex = payrollCents * 100n >= FATOR_R_THRESHOLD_PERCENT * revenueCents ? 'III' : 'V';
  const nearThreshold = payrollCents * 100n >= 26n * revenueCents && payrollCents * 100n < 30n * revenueCents;
  const table = annex === 'III' ? SIMPLES_ANNEX_III : SIMPLES_ANNEX_V;
  const index = table.findIndex(row => revenueCents * 12n <= row.upToCents * monthCount);
  if (index < 0) return { status: 'OVER_LIMIT', ratioHundredths, annex, nearThreshold };
  const row = table[index];
  // Alíquota efetiva = (RBT12 × nominal − PD) ÷ RBT12, em centésimos de ponto percentual.
  const denominator = revenueCents * 12n;
  const effectiveHundredths = Number(halfUp(row.nominalHundredths * denominator - row.deductionCents * 10000n * monthCount, denominator));
  return { status: 'OK', ratioHundredths, annex, nearThreshold, bracket: index + 1, effectiveHundredths };
}
