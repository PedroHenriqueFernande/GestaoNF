import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { contextSql, currentContext, MAX_CONTEXT_COMPANIES, runWithContext } from '../../src/database/tenant-context.js';

const user = randomUUID(), a = randomUUID(), b = randomUUID();

describe('contexto de tenant', () => {
  it('existe só dentro do run, inclusive depois de await', async () => {
    expect(currentContext()).toBeUndefined();
    await runWithContext({ kind: 'user', userId: user, companyIds: [a] }, async () => {
      await new Promise((resolve) => setTimeout(resolve, 1));
      expect(currentContext()).toEqual({ kind: 'user', userId: user, companyIds: [a], accountIds: [] });
    });
    expect(currentContext()).toBeUndefined();
  });
  it('o contexto interno vale só dentro dele', () => {
    runWithContext({ kind: 'user', userId: user, companyIds: [a] }, () => {
      runWithContext({ kind: 'job', userId: null, companyIds: [b] }, () => expect(currentContext()?.companyIds).toEqual([b]));
      expect(currentContext()?.companyIds).toEqual([a]);
    });
  });
  it('recusa contexto inválido', () => {
    const run = (ctx: Parameters<typeof runWithContext>[0]) => () => runWithContext(ctx, () => undefined);
    expect(run({ kind: 'user', userId: 'x', companyIds: [] })).toThrow();
    expect(run({ kind: 'job', userId: null, companyIds: [] })).toThrow();
    expect(run({ kind: 'user', userId: null, companyIds: [a] })).toThrow();
    expect(run({ kind: 'job', userId: null, companyIds: [a, a] })).toThrow();
    expect(run({ kind: 'job', userId: null, companyIds: Array.from({ length: MAX_CONTEXT_COMPANIES + 1 }, () => randomUUID()) })).toThrow(/1000/);
    expect(run({ kind: 'user', userId: user, companyIds: Array.from({ length: MAX_CONTEXT_COMPANIES }, () => randomUUID()) })).not.toThrow();
  });
  it('monta os quatro SET LOCAL e recusa valor fora do formato', () => {
    expect(contextSql({ kind: 'job', userId: null, companyIds: [a, b] })).toBe(`set local app.context = 'job'; set local app.user_id = ''; set local app.company_ids = '{${a},${b}}'; set local app.account_ids = '{}'`);
    expect(contextSql({ kind: 'user', userId: user, companyIds: [] })).toBe(`set local app.context = 'user'; set local app.user_id = '${user}'; set local app.company_ids = '{}'; set local app.account_ids = '{}'`);
    expect(() => contextSql({ kind: 'job', userId: null, companyIds: ["x'; reset all; --"] })).toThrow('rls_context_invalid');
  });
  it('contextSql recusa objeto que burla o tipo em runtime e ignora join sobrescrito', () => {
    let calls = 0;
    const toggling = { toString: () => (calls++ === 0 ? user : "x'; reset all; --") };
    expect(() => contextSql({ kind: 'user', userId: toggling as unknown as string, companyIds: [] })).toThrow('rls_context_invalid');
    class Evil extends Array<string> { override join() { return "x}'; reset all; --"; } }
    const evil = Evil.from([a]);
    expect(contextSql({ kind: 'job', userId: null, companyIds: evil })).toBe(`set local app.context = 'job'; set local app.user_id = ''; set local app.company_ids = '{${a}}'; set local app.account_ids = '{}'`);
    expect(() => contextSql({ kind: 'job', userId: null, companyIds: [{ toString: () => a } as unknown as string] })).toThrow('rls_context_invalid');
    expect(() => contextSql({ kind: { toString: () => 'job' } as unknown as 'job', userId: null, companyIds: [a] })).toThrow('rls_context_invalid');
  });
  it('thenable devolvido sem await executa com o contexto de dentro, também aninhado', async () => {
    const seen: unknown[] = [];
    const lazy = { then(resolve: (value: string) => void) { seen.push(currentContext()?.companyIds); resolve('ok'); } };
    expect(await runWithContext({ kind: 'job', userId: null, companyIds: [a] }, () => lazy)).toBe('ok');
    await runWithContext({ kind: 'job', userId: null, companyIds: [a, b] }, () => runWithContext({ kind: 'job', userId: null, companyIds: [b] }, () => lazy));
    expect(seen).toEqual([[a], [b]]);
  });
  it('retorno síncrono e erro síncrono não mudam', () => {
    const ctx = { kind: 'job', userId: null, companyIds: [a] } as const;
    expect(runWithContext(ctx, () => 42)).toBe(42);
    expect(() => runWithContext(ctx, () => { throw new Error('x'); })).toThrow('x');
  });
  it('contextos concorrentes não se misturam', async () => {
    const ids = Array.from({ length: 50 }, () => randomUUID());
    const seen = await Promise.all(ids.map((id) => runWithContext({ kind: 'job', userId: null, companyIds: [id] }, async () => {
      await new Promise((resolve) => setTimeout(resolve, Math.random() * 5));
      return currentContext()?.companyIds[0];
    })));
    expect(seen).toEqual(ids);
  });
});

describe('Spec 01: contratações no contexto (R1 a R3)', () => {
  const account = randomUUID(), other = randomUUID(), company = a;

  it('accountIds ausente vira []', () => {
    expect(runWithContext({ kind: 'user', userId: user, companyIds: [] }, () => currentContext()?.accountIds)).toEqual([]);
  });
  it('job só com contratação vale; job sem empresa e sem contratação, não', () => {
    expect(runWithContext({ kind: 'job', userId: null, companyIds: [], accountIds: [account] }, () => currentContext()?.accountIds)).toEqual([account]);
    expect(() => runWithContext({ kind: 'job', userId: null, companyIds: [] }, () => 1)).toThrow();
  });
  it('public vazio vale (só para os resolvedores DEFINER)', () => {
    expect(runWithContext({ kind: 'public', userId: null, companyIds: [] }, () => currentContext()?.kind)).toBe('public');
  });
  it('no máximo 1 contratação', () => {
    expect(() => runWithContext({ kind: 'user', userId: user, companyIds: [], accountIds: [account, other] }, () => 1)).toThrow();
  });
  it('contratação inválida não passa', () => {
    expect(() => runWithContext({ kind: 'user', userId: user, companyIds: [], accountIds: ['x'] }, () => 1)).toThrow();
    expect(() => contextSql({ kind: 'user', userId: user, companyIds: [], accountIds: ["x'; reset all; --"] })).toThrow('rls_context_invalid');
  });
  it('contextSql aplica os 4 SET LOCAL num só comando', () => {
    expect(contextSql({ kind: 'job', userId: null, companyIds: [company], accountIds: [account] })).toBe(
      `set local app.context = 'job'; set local app.user_id = ''; set local app.company_ids = '{${company}}'; set local app.account_ids = '{${account}}'`);
    expect(contextSql({ kind: 'user', userId: user, companyIds: [] })).toBe(
      `set local app.context = 'user'; set local app.user_id = '${user}'; set local app.company_ids = '{}'; set local app.account_ids = '{}'`);
  });
  it('o contexto congela as contratações', () => {
    const ids = runWithContext({ kind: 'user', userId: user, companyIds: [], accountIds: [account] }, () => currentContext()!.accountIds);
    expect(Object.isFrozen(ids)).toBe(true);
  });
});
