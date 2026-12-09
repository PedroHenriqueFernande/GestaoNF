import type { NfseSnapshot } from './nfse.types.js';

/** JSON with sorted keys: PostgreSQL's jsonb does not preserve key order, so stored and freshly built snapshots must be compared canonically. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.entries(value as Record<string, unknown>).filter(([, v]) => v !== undefined).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
  return JSON.stringify(value) ?? 'null';
}

/**
 * Conteúdo que vai para a nota: regra única para decidir se duas versões são a mesma nota (Spec Alíquota D30; Spec Nero NFS-e D14).
 * Editar a venda recria os itens, então o id do item fica fora; `group.key` é hash técnico e também fica fora.
 */
export function fiscalContent(snapshot: NfseSnapshot): string {
  return canonicalJson([snapshot.groups.map(({ key: _key, ...group }) => ({ ...group, items: group.items.map(({ id: _id, ...item }) => item) })),
    snapshot.customer, snapshot.issuer, snapshot.simplesOption, snapshot.specialTaxRegime]);
}
