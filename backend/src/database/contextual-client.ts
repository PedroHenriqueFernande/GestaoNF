import type { Sql, TransactionSql } from 'postgres';
import { contextSql, currentContext, type TenantContext } from './tenant-context.js';

type TxFn = (tx: TransactionSql) => unknown;

/**
 * Pool do papel app com contexto (Spec mestra 3.2, D7). Com contexto ativo, toda transação começa com o SET LOCAL do contexto
 * e toda consulta avulsa vira transação curta; sem contexto, repassa como antes. O contexto é lido uma vez, na criação.
 * Contrato com o Drizzle 0.45.3 (postgres-js): ele só chama `begin` e `unsafe` (com `await` ou `.values()`) no cliente raiz.
 * Verificado em tests/rls/contextual-client.test.ts (C3); trocar a versão exige refazer a matriz.
 */
export function contextualClient(client: Sql): Sql {
  return new Proxy(client, {
    get(target, property, receiver) {
      if (property === 'begin') return contextualBegin(target);
      if (property === 'unsafe') return contextualUnsafe(target);
      return Reflect.get(target, property, receiver);
    },
    // Template tag na raiz (sql`...`) não passa por `begin` nem `unsafe`: com contexto, falha alto em vez de rodar sem ele.
    apply(target, thisArg, args) {
      if (currentContext()) throw new Error('rls_unsupported_client_api');
      return Reflect.apply(target, thisArg, args);
    },
  });
}

/**
 * O SET LOCAL sai sem `await`: é consulta simples (sem parâmetros), e o postgres.js a envia na mesma escrita da primeira
 * consulta de `fn`, na ordem de criação. Se falhar, a transação aborta e o postgres.js devolve o erro dela no lugar do 25P02
 * da consulta seguinte (index.js:272); o handler da transação já trata a rejeição (index.js:292); `await applied` cobre `fn` sem consultas e, se `fn` falhar, o erro do SET LOCAL prevalece sobre o de `fn`.
 */
function inContext(context: TenantContext, fn: TxFn): TxFn {
  return async (tx) => {
    const applied = tx.unsafe(contextSql(context)).execute();
    let result: unknown;
    try {
      const x = fn(tx); // forma array do `begin` do postgres.js: begin((tx) => [tx`...`, tx`...`])
      result = await (Array.isArray(x) ? Promise.all(x) : x);
    } catch (error) {
      await applied; // se o SET LOCAL falhou, o erro dele prevalece; senão, passa e o erro de `fn` segue
      throw error;
    }
    await applied;
    return result;
  };
}

function contextualBegin(target: Sql): Sql['begin'] {
  const begin = (...args: [TxFn] | [string, TxFn]) => {
    const context = currentContext();
    const wrap = (fn: TxFn) => (context ? inContext(context, fn) : fn);
    return args.length === 2 ? target.begin(args[0], wrap(args[1])) : target.begin(wrap(args[0]));
  };
  // Cast: `begin` tem sobrecargas (com e sem opções) que uma função só não expressa no tipo.
  return begin as unknown as Sql['begin'];
}

function contextualUnsafe(target: Sql): Sql['unsafe'] {
  const unsafe = (...args: Parameters<Sql['unsafe']>) => {
    const context = currentContext();
    if (!context) return target.unsafe(...args);
    const run = (values: boolean) => target.begin(inContext(context, async (tx) => {
      const pending = tx.unsafe(...args);
      return values ? await pending.values() : await pending;
    }));
    // Só o que o Drizzle usa de PendingQuery: `await` e `.values()` (C3). Os demais métodos não existem aqui de propósito.
    return { values: () => run(true), then: (resolve: (value: unknown) => unknown, reject?: (reason: unknown) => unknown) => run(false).then(resolve, reject) };
  };
  return unsafe as unknown as Sql['unsafe'];
}
