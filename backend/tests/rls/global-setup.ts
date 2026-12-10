import { config } from 'dotenv';
import { fileURLToPath } from 'node:url';
import { assertLocalTestTarget } from '@gestaonf/database/migration-target';
import { bootstrapRoles, rolesFromEnvironment } from '../../scripts/db-bootstrap-roles.js';

/** Papéis valem para o cluster: cria uma vez por execução da suíte (Spec 00, R21). */
export default async function setup() {
  config({ path: fileURLToPath(new URL('../../../.env', import.meta.url)), quiet: true });
  const admin = process.env.CRM_TEST_DATABASE_URL ?? process.env.MIGRATION_DATABASE_URL;
  if (!admin) throw new Error('Defina MIGRATION_DATABASE_URL (dono do banco) para os testes de banco');
  assertLocalTestTarget(admin); // R29: testes criam e apagam bancos; nunca fora do banco local
  await bootstrapRoles(admin, rolesFromEnvironment());
}
