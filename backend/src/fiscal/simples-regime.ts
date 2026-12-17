import { z } from 'zod';

// O GestãoNF atende só o Simples Nacional "puro": ISS e tributos federais apurados no DAS e sem regime especial municipal.
// Por isso esses dois valores não são escolhidos pelo usuário: o sistema sempre os define.

/** regApTribSN: só existe para ME/EPP (e opção pendente); 1 = federais e ISS pelo Simples. MEI não informa. */
export function simplesTaxationRegimeFor(simplesNationalOption: string | null | undefined): '1' | null {
  return simplesNationalOption === '3' || simplesNationalOption === '4' ? '1' : null;
}

/** regEspTrib: 0 = Nenhum. */
export const SPECIAL_TAX_REGIME = '0';

/**
 * Alíquota do Simples Nacional (tributos aproximados, Lei 12.741/2012), só da ME/EPP (Spec Alíquota D1, D15).
 * Fonte única: controle tributário, input da prévia, contrato, prontidão e Nero usam estas funções. A alíquota mora só no
 * controle tributário (Spec Anexo IV D9); a coluna da empresa não é mais escrita.
 * O CHECK companies_simples_total_tax_chk (backend/database/src/schema.ts) repete o limite 33.
 */
export const SIMPLES_TOTAL_TAX_MAX = 33;
/** Revisão de controle de ME/EPP sem a alíquota (Spec Anexo IV §7). */
export const SIMPLES_TOTAL_TAX_REQUIRED_MESSAGE = 'Informe a Alíquota do Simples Nacional (tributos aproximados). Ela é obrigatória para ME/EPP.';
/** Prévia de venda de ME/EPP sem alíquota em nenhum controle nem reserva legada (Spec Anexo IV §8). */
export const SIMPLES_TOTAL_TAX_SALE_MESSAGE = 'Escolha na venda um controle tributário com a Alíquota do Simples Nacional (tributos aproximados). Cadastre em Fiscal › Controle de tributação.';
export const SIMPLES_TOTAL_TAX_MESSAGE = 'Informe a alíquota do Simples Nacional com até duas casas decimais, maior que zero e até 33,00%.';
const SIMPLES_TOTAL_TAX_PATTERN = /^\d{1,2}(?:\.\d{1,2})?$/;

/** Aceita vírgula ou ponto (texto ou número) e devolve "N.NN". */
export const simplesTotalTaxPercentSchema = z.union([z.string(), z.number()], { error: SIMPLES_TOTAL_TAX_MESSAGE })
  .transform((value) => String(value).trim().replace(',', '.'))
  .refine((value) => SIMPLES_TOTAL_TAX_PATTERN.test(value) && Number(value) > 0 && Number(value) <= SIMPLES_TOTAL_TAX_MAX, SIMPLES_TOTAL_TAX_MESSAGE)
  .transform((value) => {
    const [integer, decimals = ''] = value.split('.');
    return `${Number(integer)}.${decimals.padEnd(2, '0')}`;
  });

/** Valor válido normalizado, ou null (ausente, zero, fora da faixa ou texto). */
export function normalizeSimplesTotalTax(value: unknown): string | null {
  const parsed = simplesTotalTaxPercentSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

/** "6.00" vira "6,00%" (textos da prontidão e do Nero). */
export function formatSimplesTotalTax(value: string): string {
  const [integer, decimals = ''] = value.split('.');
  return `${integer},${decimals.padEnd(2, '0')}%`;
}

/**
 * D16/D9: o primeiro candidato válido, na ordem recebida (input da API, nota substituída, controle do item, reserva legada do item).
 * Só a ME/EPP (opção 3) informa pTotTribSN; nos demais regimes o resultado é null.
 */
export function resolveSimplesTotalTax(simplesNationalOption: string | null | undefined, candidates: unknown[]): string | null {
  if (simplesNationalOption !== '3') return null;
  for (const candidate of candidates) {
    const value = normalizeSimplesTotalTax(candidate);
    if (value) return value;
  }
  return null;
}
