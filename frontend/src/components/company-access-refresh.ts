import type { QueryClient } from '@tanstack/react-query';

type RefreshState = { pending?: Promise<void>; failures: WeakMap<object, Promise<void>> };
const refreshes = new WeakMap<QueryClient, RefreshState>();

/** QueryCache e filtros recebem a mesma instância de erro. Compartilhar também
 * o resultado por erro evita uma segunda recarga se o efeito React vier depois
 * de a primeira já terminar. Erros distintos simultâneos compartilham pending.
 */
export function refreshCompanyAccess(client: QueryClient, error?: unknown): Promise<void> {
  let state = refreshes.get(client);
  if (!state) { state = { failures: new WeakMap() }; refreshes.set(client, state); }
  const failure = error !== null && typeof error === 'object' ? error : undefined;
  const previous = failure && state.failures.get(failure);
  if (previous) return previous;
  const refresh = state.pending ?? client.invalidateQueries(
    { queryKey: ['companies'], exact: true }, { cancelRefetch: false, throwOnError: true },
  );
  state.pending = refresh;
  if (failure) state.failures.set(failure, refresh);
  const current = state;
  const finish = () => { if (current.pending === refresh) current.pending = undefined; };
  void refresh.then(finish, finish);
  return refresh;
}
