import { AsyncLocalStorage } from 'node:async_hooks';
import { z } from 'zod';

/** Quem pede e para quais empresas (Spec mestra 3.2). Empresas só de resolveMemberships, resolvedor ou linha reservada (I5). */
export type TenantContext = Readonly<{ kind: 'user' | 'job' | 'public'; userId: string | null; companyIds: readonly string[] }>;

const storage = new AsyncLocalStorage<TenantContext>();

/**
 * Teto técnico do contexto, não regra de negócio (Spec 00, R10). As empresas vêm só do banco (I5): o limite de 50 vale
 * para o `companyIds=` do cliente (CompanyScopeGuard) e o de 5 para o turno do Nero; `companies=all` traz todas as
 * autorizadas. Com 1000 UUIDs, o literal do SET LOCAL tem 37 KB e custa cerca de 0,5 ms.
 */
export const MAX_CONTEXT_COMPANIES = 1000;

const contextSchema = z.object({
  kind: z.enum(['user', 'job', 'public']),
  userId: z.uuid().nullable(),
  companyIds: z.array(z.uuid()).max(MAX_CONTEXT_COMPANIES),
})
  .refine((c) => c.companyIds.length > 0 || c.kind === 'user', 'Contexto sem empresa só vale para usuário')
  .refine((c) => c.kind !== 'user' || c.userId !== null, 'Contexto de usuário exige userId')
  .refine((c) => new Set(c.companyIds).size === c.companyIds.length, 'Empresas repetidas');

/**
 * Roda `fn` sob o contexto. Thenable devolvido por `fn` (query builder do Drizzle, consulta do postgres.js) é preguiçoso:
 * o `then` é chamado aqui dentro, e a consulta usa ESTE contexto mesmo que o `await` venha de fora ou de outro contexto (R10).
 */
export function runWithContext<T>(context: TenantContext, fn: () => PromiseLike<T>): Promise<T>;
export function runWithContext<T>(context: TenantContext, fn: () => T): T;
export function runWithContext(context: TenantContext, fn: () => unknown): unknown {
  const parsed = contextSchema.parse(context);
  return storage.run(Object.freeze({ ...parsed, companyIds: Object.freeze([...parsed.companyIds]) }), () => {
    const result = fn();
    return isThenable(result) ? new Promise((resolve, reject) => { result.then(resolve, reject); }) : result;
  });
}

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return typeof value === 'object' && value !== null && typeof (value as { then?: unknown }).then === 'function';
}

export function currentContext(): TenantContext | undefined {
  return storage.getStore();
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const KINDS: ReadonlySet<string> = new Set(['user', 'job', 'public']);

/**
 * Único ponto que aplica o contexto no banco (I4): três SET LOCAL num só comando, sempre dentro de transação.
 * Não troque por um SELECT com a função `set_config`: o SELECT tira snapshot e o `set transaction isolation level` do Drizzle falha (25001).
 * SET não aceita parâmetro: os valores só viram literal depois de conferidos aqui. Não use SET de sessão em lugar nenhum.
 */
export function contextSql(context: TenantContext): string {
  // Cada valor é lido uma só vez e exige `typeof === 'string'`: objeto com `toString` ou `join` malicioso (o tipo só vale em compilação) não passa.
  const kind: unknown = context.kind;
  const userId: unknown = context.userId;
  const source = context.companyIds;
  const uuid = (value: unknown): string => {
    if (typeof value !== 'string' || !UUID.test(value)) throw new Error('rls_context_invalid');
    return value;
  };
  if (typeof kind !== 'string' || !KINDS.has(kind)) throw new Error('rls_context_invalid');
  const user = userId === null ? '' : uuid(userId);
  const ids = Array.from(source, (id) => uuid(id)); // array comum: subclasse com `join` sobrescrito não vale
  return `set local app.context = '${kind}'; set local app.user_id = '${user}'; set local app.company_ids = '{${ids.join(',')}}'`;
}
