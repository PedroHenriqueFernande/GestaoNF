import { config } from 'dotenv';
import { createHash, createHmac, pbkdf2Sync, randomBytes } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import postgres, { type Sql } from 'postgres';
import { assertOwnerTarget, databaseTarget, isLocalDatabase, REMOTE_TARGET_VARIABLE } from '@gestaonf/database/migration-target';

/** Papéis de runtime (Spec mestra 3.1). As migrations concedem grants a estes nomes fixos. */
export const RUNTIME_ROLES = ['gestaonf_app', 'gestaonf_system'] as const;
export type RuntimeRole = typeof RUNTIME_ROLES[number];
export type RoleCredentials = { name: RuntimeRole; password: string };
/** `verifier`: alvo local ou do compose, grava o verificador SCRAM da senha. `provider`: Neon, a senha é gerada no console (Spec 00, R1). */
export type RolePassword = { kind: 'verifier'; password: string } | { kind: 'provider' };
export type RoleSpec = { name: RuntimeRole; password: RolePassword };

export function credentialsFrom(variable: string, url: string | undefined, expected: RuntimeRole): RoleCredentials {
  if (!url) throw new Error(`${variable} não definida`);
  const parsed = new URL(url);
  if (decodeURIComponent(parsed.username) !== expected) throw new Error(`${variable} deve usar o papel ${expected}`);
  const password = decodeURIComponent(parsed.password);
  if (!password) throw new Error(`${variable} sem senha`);
  return { name: expected, password };
}

/**
 * Verificador SCRAM-SHA-256 no formato do pg_authid (o mesmo que o `\password` do psql calcula): a senha não vai ao
 * servidor, ao log nem ao pg_stat_statements. Só ASCII imprimível, para o SASLprep do Postgres ser a identidade.
 */
export function scramVerifier(password: string, salt: Buffer = randomBytes(16), iterations = 4096): string {
  if (!/^[\x21-\x7e]+$/.test(password)) throw new Error('A senha do papel precisa ter só caracteres ASCII imprimíveis, sem espaço');
  const salted = pbkdf2Sync(password, salt, iterations, 32, 'sha256');
  const storedKey = createHash('sha256').update(createHmac('sha256', salted).update('Client Key').digest()).digest();
  const serverKey = createHmac('sha256', salted).update('Server Key').digest();
  return `SCRAM-SHA-256$${iterations}:${salt.toString('base64')}$${storedKey.toString('base64')}:${serverKey.toString('base64')}`;
}

const ROLE_NAME = /^gestaonf_[a-z0-9_]{1,40}$/;
/** Verificador (base64) e senha temporária (base64url) nunca têm aspas: entram como literal depois desta conferência. */
const literal = (value: string) => {
  if (!/^[A-Za-z0-9+/=$:_-]+$/.test(value)) throw new Error('Valor de senha fora do formato esperado');
  return `'${value}'`;
};

const MAX_ATTEMPTS = 5;
const sleep = (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); });

/** Papéis são do cluster: dois bootstraps em bancos diferentes podem atualizar a mesma linha de pg_authid ao mesmo tempo. */
export function isConcurrentRoleUpdate(error: unknown): boolean {
  const failure = error as { code?: unknown; message?: unknown } | null;
  return failure?.code === 'XX000' && /tuple concurrently updated/i.test(String(failure.message));
}

/** Retentativa limitada, com espera crescente, só para "tuple concurrently updated"; qualquer outro erro sobe na hora. */
export async function retryConcurrentRoleUpdate<T>(operation: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      if (!isConcurrentRoleUpdate(error) || attempt >= MAX_ATTEMPTS) throw error;
      await sleep(50 * attempt);
    }
  }
}

/** O erro de um comando com senha pode carregar o texto dele (`query`): sobe só o SQLSTATE, nunca o comando. */
function withoutStatement(error: unknown, name: string): Error {
  const code = (error as { code?: unknown } | null)?.code;
  return Object.assign(new Error(`Falha ao configurar o papel ${name} (SQLSTATE ${typeof code === 'string' ? code : 'desconhecido'})`), { code });
}

/**
 * Cria o papel se faltar e reaplica só o que um dono sem superusuário pode alterar (R1; no Neon, o `neondb_owner`).
 * No PostgreSQL 16+, um não superusuário não pode mencionar SUPERUSER no ALTER ROLE e só muda BYPASSRLS, REPLICATION
 * e CREATEDB se os tiver: esses atributos ficam no padrão do CREATE ROLE (desligados) e são conferidos no fim.
 * Senha: `verifier` grava o verificador SCRAM; `provider` (Neon: recusa verificador e guarda o texto do comando no
 * pg_stat_statements) cria com senha temporária descartada e nunca troca a senha de papel existente.
 */
export async function ensureRole(sql: Sql, name: string, password: RolePassword): Promise<'created' | 'existing'> {
  if (!ROLE_NAME.test(name)) throw new Error('Nome de papel inválido');
  const run = (statement: string) => retryConcurrentRoleUpdate(() => sql.unsafe(statement)).catch((error: unknown) => { throw withoutStatement(error, name); });
  const [found] = await sql`select 1 as found from pg_roles where rolname = ${name}`;
  let created = false;
  if (!found) {
    // Neon: papel criado sem senha não pode receber senha pelo console; a temporária é aleatória e nunca é usada.
    const initial = password.kind === 'provider' ? ` PASSWORD ${literal(randomBytes(24).toString('base64url'))}` : '';
    created = await run(`CREATE ROLE ${name} WITH LOGIN NOINHERIT${initial}`).then(() => true, (error: Error & { code?: unknown }) => {
      if (error.code === '42710' || error.code === '23505') return false; // criado por outro bootstrap ao mesmo tempo
      throw error;
    });
  }
  const verifier = password.kind === 'verifier' ? ` PASSWORD ${literal(scramVerifier(password.password))}` : '';
  await run(`ALTER ROLE ${name} WITH LOGIN NOINHERIT NOCREATEROLE${verifier}`);
  const [grant] = await sql<{ statement: string }[]>`select format('GRANT CONNECT ON DATABASE %I TO %I', current_database(), ${name}::text) as statement`;
  await run(grant.statement);
  const [role] = await sql<{ ok: boolean }[]>`select (rolcanlogin and not rolsuper and not rolbypassrls and not rolinherit
    and not rolcreatedb and not rolcreaterole and not rolreplication) as ok from pg_roles where rolname = ${name}`;
  if (!role?.ok) throw new Error(`Papel ${name} com atributos fora do exigido; corrija como superusuário ou no console do provedor`);
  return created ? 'created' : 'existing';
}

/** Idempotente, inclusive em corrida. Nunca imprime a senha. Devolve os papéis criados com senha temporária (modo provider). */
export async function bootstrapRoles(adminUrl: string, roles: readonly RoleSpec[]): Promise<RuntimeRole[]> {
  const sql = postgres(adminUrl, { max: 1, onnotice: () => {} });
  const pending: RuntimeRole[] = [];
  try {
    // Dois bootstraps ao mesmo tempo atualizam a mesma linha de pg_authid e o Postgres responde "tuple concurrently updated"
    // (XX000): o lock de sessão (a conexão é única, max: 1) serializa; o fim da conexão o libera. Vale por banco.
    await sql`select pg_advisory_lock(hashtext('gestaonf_bootstrap_roles'))`;
    for (const role of roles) {
      if (!RUNTIME_ROLES.includes(role.name)) throw new Error('Papel de runtime desconhecido');
      const outcome = await ensureRole(sql, role.name, role.password);
      if (outcome === 'created' && role.password.kind === 'provider') pending.push(role.name);
    }
  } finally {
    await sql.end();
  }
  return pending;
}

export function rolesFromEnvironment(env: NodeJS.ProcessEnv = process.env): RoleSpec[] {
  return [
    credentialsFrom('DATABASE_URL', env.DATABASE_URL, 'gestaonf_app'),
    credentialsFrom('SYSTEM_DATABASE_URL', env.SYSTEM_DATABASE_URL, 'gestaonf_system'),
  ].map(({ name, password }) => ({ name, password: { kind: 'verifier', password } }));
}

/** R1/R29: alvo local usa as senhas das URLs, no mesmo host e banco do dono. Alvo remoto (Neon) não lê senha nenhuma. */
export function rolesForTarget(adminUrl: string, env: NodeJS.ProcessEnv = process.env): RoleSpec[] {
  if (!isLocalDatabase(adminUrl)) return RUNTIME_ROLES.map((name) => ({ name, password: { kind: 'provider' } }));
  const roles = rolesFromEnvironment(env); // ausência de variável cai em "não definida", antes da conferência de banco
  for (const variable of ['DATABASE_URL', 'SYSTEM_DATABASE_URL'] as const) {
    if (databaseTarget(env[variable]!) !== databaseTarget(adminUrl)) throw new Error(`${variable} aponta para outro banco que MIGRATION_DATABASE_URL`);
  }
  return roles;
}

async function main() {
  // R29: a confirmação de alvo remoto é lida antes do .env, para nunca vir de arquivo.
  const remoteConfirmation = process.env[REMOTE_TARGET_VARIABLE];
  config({ path: fileURLToPath(new URL('../../.env', import.meta.url)), quiet: true });
  const admin = process.env.MIGRATION_DATABASE_URL;
  if (!admin) throw new Error('MIGRATION_DATABASE_URL não definida');
  assertOwnerTarget(admin, 'db:bootstrap', remoteConfirmation);
  const pending = await bootstrapRoles(admin, rolesForTarget(admin));
  console.log(`Papéis conferidos em ${databaseTarget(admin)}: gestaonf_app, gestaonf_system.`);
  if (pending.length) console.log(`Criados com senha temporária descartada: ${pending.join(', ')}. Gere a senha de cada um no console do Neon (Roles, Reset password) antes de configurar a API e o worker.`);
  else if (!isLocalDatabase(admin)) console.log('Alvo remoto: as senhas dos papéis não foram alteradas.');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error: unknown) => { console.error(error instanceof Error ? error.message : 'Falha no bootstrap de papéis'); process.exitCode = 1; });
}
