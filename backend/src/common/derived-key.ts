import { createHash } from 'node:crypto';

/** UUID determinístico a partir de uma semente (sha256), no formato de `operationKey` do Nero. Chave idempotente derivada de outra. */
export function derivedKey(seed: string): string {
  const hex = createHash('sha256').update(seed).digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}
