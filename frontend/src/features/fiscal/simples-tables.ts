/** LC 123/2006 com a LC 155/2016 (Anexos III e V), vigentes desde 2018. Faixas 1 a 5 iguais em 2027 (Spec Anexo IV F11, P-3).
 *  A faixa 6 fica fora de propósito: acima de R$ 3,6 milhões o ISS sai do DAS e a tabela de 2027 ainda não foi conferida. */
export const SIMPLES_TABLES_VERSION = 'LC 123/2006 com LC 155/2016, faixas 1 a 5';

export type SimplesBracket = { upToCents: bigint; nominalHundredths: bigint; deductionCents: bigint };

const bracket = (upTo: number, nominalHundredths: number, deduction: number): SimplesBracket =>
  ({ upToCents: BigInt(upTo) * 100n, nominalHundredths: BigInt(nominalHundredths), deductionCents: BigInt(deduction) * 100n });

export const SIMPLES_ANNEX_III = [
  bracket(180000, 600, 0), bracket(360000, 1120, 9360), bracket(720000, 1350, 17640), bracket(1800000, 1600, 35640), bracket(3600000, 2100, 125640),
] as const;
export const SIMPLES_ANNEX_V = [
  bracket(180000, 1550, 0), bracket(360000, 1800, 4500), bracket(720000, 1950, 9900), bracket(1800000, 2050, 17100), bracket(3600000, 2300, 62100),
] as const;
export const FATOR_R_THRESHOLD_PERCENT = 28n;
/** Teto do Simples Nacional (RBT12) em centavos. */
export const SIMPLES_ANNUAL_LIMIT_CENTS = 3_600_000n * 100n;
