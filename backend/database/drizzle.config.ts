import { config } from 'dotenv';
import { defineConfig } from 'drizzle-kit';
import { fileURLToPath } from 'node:url';
import { assertNoRemoteConfirmationFile, assertOwnerTarget, REMOTE_TARGET_VARIABLE } from './src/migration-target.js';

// R29: a confirmação de alvo remoto é lida antes do .env, para nunca vir de arquivo. O drizzle-kit já carregou o .env do
// diretório atual antes deste arquivo; se ele definir a confirmação, recusa.
assertNoRemoteConfirmationFile(process.cwd());
const remoteConfirmation = process.env[REMOTE_TARGET_VARIABLE];
config({ path: fileURLToPath(new URL('../../.env', import.meta.url)) });

const databaseUrl = process.env.MIGRATION_DATABASE_URL;

if (!databaseUrl) {
  throw new Error('MIGRATION_DATABASE_URL não definida (dono do banco, só para migrations). Copie .env.example para .env na raiz.');
}
assertOwnerTarget(databaseUrl, 'drizzle-kit', remoteConfirmation);

export default defineConfig({
  dialect: 'postgresql',
  schema: './src/schema.ts',
  out: './drizzle',
  dbCredentials: { url: databaseUrl },
  strict: true,
  verbose: true,
});
