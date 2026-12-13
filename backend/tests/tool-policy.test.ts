import { describe, expect, it } from 'vitest';
import { ALL_PERMISSIONS, type PermissionKey } from '@gestaonf/permissions';
import { AccountOwnerRequiredException, assertPolicy, toolAllowed, toolPolicy, type Actor } from '../src/permissions/actor.js';

const actor = (accountOwner: boolean, permissions: readonly PermissionKey[] = []): Actor =>
  ({ userId: 'u', companyId: 'c', accountId: 'a', accountOwner, permissions: new Set(permissions), access: 'OPERATIONAL' });

describe('toolPolicy (Spec C1 D1, T1)', () => {
  it("'ACCOUNT_OWNER' vira a política de titular, nunca uma chave de permissão", () => {
    expect(toolPolicy('ACCOUNT_OWNER')).toEqual({ kind: 'owner' });
  });

  it('o titular passa; um membro com todas as chaves é negado com AccountOwnerRequiredException', () => {
    expect(toolAllowed(actor(true, ALL_PERMISSIONS), 'ACCOUNT_OWNER')).toBe(true);
    expect(toolAllowed(actor(false, ALL_PERMISSIONS), 'ACCOUNT_OWNER')).toBe(false);
    expect(() => assertPolicy(actor(false, ALL_PERMISSIONS), toolPolicy('ACCOUNT_OWNER'), 'tool:teste')).toThrow(AccountOwnerRequiredException);
  });

  it('os ramos já usados pelo Nero e pelo assistente de suporte continuam iguais', () => {
    expect(toolPolicy('ANY_MEMBER')).toEqual({ kind: 'member' });
    expect(toolPolicy('customers.access')).toEqual({ kind: 'all', keys: ['customers.access'] });
    expect(toolPolicy(['sales.access', 'finance.access'])).toEqual({ kind: 'any', keys: ['sales.access', 'finance.access'] });
    expect(toolAllowed(actor(false), 'ANY_MEMBER')).toBe(true);
    expect(toolAllowed(actor(false, ['customers.access']), 'customers.access')).toBe(true);
    expect(toolAllowed(actor(false), 'customers.access')).toBe(false);
  });
});
