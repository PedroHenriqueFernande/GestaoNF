// backend/tests/rls/context-kit.ts
import { runWithContext, type TenantContext } from '../../src/database/tenant-context.js';

export const companyContext = (companyId: string, userId: string | null = null): TenantContext =>
  ({ kind: userId ? 'user' : 'job', userId, companyIds: [companyId] });

export const asCompany = <T>(companyId: string, userId: string | null, fn: () => PromiseLike<T>): Promise<T> => runWithContext(companyContext(companyId, userId), fn);
export const asUser = <T>(userId: string, fn: () => PromiseLike<T>): Promise<T> => runWithContext({ kind: 'user', userId, companyIds: [] }, fn);

/**
 * Tipo do serviço sob `withContext`: o retorno que é thenable (inclusive builder preguiçoso do Drizzle) vira Promise nativa,
 * porque `runWithContext` o resolve dentro do contexto. Em método com sobrecargas, o TypeScript infere só a última.
 */
export type InContext<T> = {
  [K in keyof T]: T[K] extends (...args: infer A) => infer R ? (...args: A) => (R extends PromiseLike<infer U> ? Promise<U> : R) : T[K];
};

/** Proxy de teste: cada método do serviço roda com o contexto dado, ou calculado na hora da chamada (empresa criada no beforeEach). */
export function withContext<T extends object>(target: T, context: TenantContext | (() => TenantContext)): InContext<T> {
  return new Proxy(target, {
    get(object, key, receiver) {
      const value = Reflect.get(object, key, receiver);
      if (typeof value !== 'function') return value;
      return (...args: unknown[]) => runWithContext(typeof context === 'function' ? context() : context, () => value.apply(object, args));
    },
  }) as InContext<T>;
}

/**
 * Como `withContext`, mas o contexto vem do 1º argumento da chamada (`{ userId, companyId }`, o `CrmContext` que o guard monta):
 * o teste chama o serviço direto com o autor de cada caso, e o contexto acompanha. Sem esse argumento, a chamada segue sem contexto.
 */
export function withCallerContext<T extends object>(target: T): InContext<T> {
  return new Proxy(target, {
    get(object, key, receiver) {
      const value = Reflect.get(object, key, receiver);
      if (typeof value !== 'function') return value;
      return (...args: unknown[]) => {
        const caller = args[0] as { userId?: unknown; companyId?: unknown } | undefined;
        if (typeof caller?.userId === 'string' && typeof caller.companyId === 'string') {
          return runWithContext(companyContext(caller.companyId, caller.userId), () => value.apply(object, args));
        }
        return value.apply(object, args);
      };
    },
  }) as InContext<T>;
}
