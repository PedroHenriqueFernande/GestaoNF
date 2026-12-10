// backend/src/database/database-boot-check.ts
import { Logger } from '@nestjs/common';
import type { Sql } from 'postgres';

export type RuntimeRoleRow = { role: string; superuser: boolean; bypass_rls: boolean; owns_tables: boolean };
export type BootCheckFailure = 'role_not_found' | 'unexpected_role' | 'superuser' | 'bypass_rls' | 'owns_tables';

export function bootCheckFailure(row: RuntimeRoleRow | undefined, expectedRole: string): BootCheckFailure | null {
  if (!row) return 'role_not_found';
  if (row.role !== expectedRole) return 'unexpected_role';
  if (row.superuser) return 'superuser';
  if (row.bypass_rls) return 'bypass_rls';
  if (row.owns_tables) return 'owns_tables';
  return null;
}

// Pertencer ao papel dono equivale a ser dono para o RLS: daí pg_has_role(..., 'MEMBER').
const ROLE_SQL = `select current_user::text as role, r.rolsuper as superuser, r.rolbypassrls as bypass_rls,
  exists (select 1 from pg_class c join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public' and c.relkind in ('r', 'p') and pg_has_role(current_user, c.relowner, 'MEMBER')) as owns_tables
  from pg_roles r where r.rolname = current_user`;

const logger = new Logger('DatabaseBootCheck');

/** I1: o processo não sobe com um papel que ignore o RLS (Spec mestra 3.1). */
export async function assertRuntimeRole(client: Sql, expectedRole: string, pool: 'app' | 'system') {
  const [row] = await client.unsafe<RuntimeRoleRow[]>(ROLE_SQL);
  const failure = bootCheckFailure(row, expectedRole);
  if (!failure) return;
  logger.error({ event: 'rls_boot_check_failed', pool, role: row?.role ?? null, reason: failure });
  throw new Error(`Papel de banco inválido no pool ${pool}: ${failure}`);
}
