import { describe, expect, expectTypeOf, it } from 'vitest';
import type { AccountDb, AccountTx } from '../src/accounts/account-policy.js';
import type { DbExecutor, Tx } from '../src/assistant/db-types.js';
import { requireTransaction } from '../src/assistant/tools/user-operations.js';
import type { EmailTransaction } from '../src/emails/emails.service.js';

describe('tipos de transação (Spec C1 §16)', () => {
  it('AccountTx, EmailTransaction e Tx são o mesmo tipo; AccountDb e DbExecutor também', () => {
    expectTypeOf<AccountTx>().toEqualTypeOf<Tx>();
    expectTypeOf<EmailTransaction>().toEqualTypeOf<Tx>();
    expectTypeOf<AccountDb>().toEqualTypeOf<DbExecutor>();
  });

  it('requireTransaction devolve a transação e recusa o banco fora de transação', () => {
    const tx = { rollback() { throw new Error('não chamado'); } } as unknown as DbExecutor;
    expect(requireTransaction(tx)).toBe(tx);
    expect(() => requireTransaction({} as unknown as DbExecutor)).toThrow('Operação de usuários exige transação');
    expectTypeOf(requireTransaction).returns.toEqualTypeOf<Tx>();
  });
});
