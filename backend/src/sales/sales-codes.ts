import { randomInt } from 'node:crypto';

/** Restrição do registro permanente atingida quando o número já foi sorteado. */
export const ORDER_CODE_TAKEN = 'sale_order_codes_pk';

export function orderCode(): string { return randomInt(100_000).toString().padStart(5, '0'); }
export function paycodes(count: number): string[] {
  const codes = new Set<string>();
  while (codes.size < count) codes.add(randomInt(10_000).toString().padStart(4, '0'));
  return [...codes];
}
