// backend/tests/rls/volume-kit.ts
// Volume dos F7 (Specs 03 e 04): clona a árvore-modelo de cada empresa trocando colunas por expressões SQL.
import type { TransactionSql } from 'postgres';

/** Insere em `table` uma linha por linha de `from`, com as colunas de `overrides` trocadas por expressões SQL (r = linha-modelo, v = vol). */
export async function cloneRows(tx: TransactionSql, table: string, from: string, overrides: Record<string, string>) {
  const columns = (await tx<{ name: string }[]>`select attname as name from pg_attribute where attrelid = ${`public.${table}`}::regclass
    and attnum > 0 and not attisdropped and attgenerated = '' and attidentity = '' order by attnum`).map((row) => row.name);
  const values = columns.map((column) => overrides[column] ?? `r."${column}"`);
  await tx.unsafe(`insert into public."${table}" (${columns.map((c) => `"${c}"`).join(', ')}) select ${values.join(', ')} from ${from}`);
}
