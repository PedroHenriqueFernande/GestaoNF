import { sql, type SQL } from 'drizzle-orm';
import type { AnyPgColumn, AnyPgTable } from 'drizzle-orm/pg-core';

/**
 * Linhas que a transação atual criou ou alterou (`xmin` = id da transação corrente). Não usa `created_at < now()`:
 * esse filtro também esconderia linhas gravadas por transações concorrentes que começaram depois desta.
 *
 * Limitação: uma linha gravada dentro de um savepoint (`tx.transaction` aninhado do Drizzle ou bloco `EXCEPTION` em PL/pgSQL) recebe o
 * `xid` da subtransação e NÃO é reconhecida como "desta transação". Quem usa estes helpers não pode gravar contato, negociação ou reunião em savepoint.
 */
export const touchedByThisTransaction = (table: AnyPgTable): SQL => sql`${table}.xmin = pg_current_xact_id()::xid`;

/** Linhas criadas pela transação atual (`created_at` é o default `now()` do banco, o início da transação; exclui as só alteradas por ela). */
export const createdByThisTransaction = (table: AnyPgTable, createdAt: AnyPgColumn): SQL => sql`(${createdAt} = now() AND ${touchedByThisTransaction(table)})`;
