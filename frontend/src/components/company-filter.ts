import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import type { PermissionKey } from '@gestaonf/permissions';
import type { Company } from '../api/client';
import { companiesWithPermissions } from '../features/permissions/usePermissions';
import { refreshCompanyAccess } from './company-access-refresh';

export type CompanyFilterScreen = 'sales' | 'finance' | 'crm' | 'agenda' | 'proposals' | 'forms'
  | 'reports' | 'customers' | 'services' | 'fiscal-series' | 'fiscal-tax' | 'fiscal-xml' | 'settings';
export type CompanySelection = 'ALL' | { companyId: string };
export type EffectiveCompanyScope = { kind: 'none' }
  | { kind: 'single'; companyId: string; key: string }
  | { kind: 'all'; companyIds: readonly string[]; key: string };
export type UseCompanyFilter = (
  userId: string, screen: CompanyFilterScreen, eligibleCompanies: readonly Company[] | undefined,
  mode: 'consolidated' | 'single', preferenceEligibleIds?: ReadonlySet<string>, selectionOverride?: CompanySelection,
) => {
  rememberedSelection: CompanySelection; filterSelection: CompanySelection; scope: EffectiveCompanyScope;
  setSelection: (selection: CompanySelection) => void; revokeSelection: (error?: unknown) => void;
  revalidationBlocked: boolean; retryScope: () => void;
  /** Renderizar em role=status para anunciar perda de acesso durante o uso. */
  announcement: string;
};

export function resolveCompanyScope(selection: CompanySelection, eligible: readonly Company[], mode: 'consolidated' | 'single'): EffectiveCompanyScope {
  const first = eligible[0];
  if (!first) return { kind: 'none' };
  const selected = selection === 'ALL' ? undefined : eligible.find(c => c.id === selection.companyId);
  if (selected || mode === 'single' || eligible.length === 1) {
    const companyId = (selected ?? first).id;
    return { kind: 'single', companyId, key: `company:${companyId}` };
  }
  const companyIds = eligible.map(c => c.id).sort();
  return { kind: 'all', companyIds, key: `all:${companyIds.join(',')}` };
}

export function possibleCreationCompanies(companies: readonly Company[], scope: EffectiveCompanyScope, requires: readonly PermissionKey[]): Company[] {
  const eligible = companiesWithPermissions(companies, requires);
  if (scope.kind === 'none') return [];
  if (scope.kind === 'single') return eligible.filter(c => c.id === scope.companyId);
  return eligible.filter(c => scope.companyIds.includes(c.id));
}

const UUID = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const listeners = new Set<() => void>();
const volatilePreferences = new Map<string, string | null>();
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
function read(key: string) {
  if (volatilePreferences.has(key)) return volatilePreferences.get(key) ?? null;
  try { return sessionStorage.getItem(key); } catch { return volatilePreferences.get(key) ?? null; }
}
function write(key: string, selection: CompanySelection | null) {
  const raw = selection === null ? null : JSON.stringify(selection);
  try {
    if (raw === null) sessionStorage.removeItem(key); else sessionStorage.setItem(key, raw);
    volatilePreferences.delete(key);
  } catch { volatilePreferences.set(key, raw); /* Mantém a escolha na aba se o navegador bloquear a gravação. */ }
  listeners.forEach(listener => listener());
}
function parse(raw: string | null): CompanySelection {
  if (raw === 'ALL') return 'ALL';
  try {
    const value: unknown = raw ? JSON.parse(raw) : null;
    if (value === 'ALL') return 'ALL';
    if (value && typeof value === 'object' && 'companyId' in value && typeof value.companyId === 'string' && UUID.test(value.companyId)) return { companyId: value.companyId };
  } catch { /* Preferência inválida equivale ao padrão Todas. */ }
  return 'ALL';
}

export const useCompanyFilter: UseCompanyFilter = (userId, screen, eligibleCompanies, mode, preferenceEligibleIds, selectionOverride) => {
  const client = useQueryClient();
  const key = `gestaonf.company-filter:v1:${userId}:${screen}`;
  const raw = useSyncExternalStore(subscribe, () => read(key), () => null);
  const rememberedSelection = parse(raw);
  const [revokedKey, setRevokedKey] = useState<string>();
  type Revalidation = { key: string; scopeKey: string; stage: 'refreshing' | 'blocked' };
  const [revalidation, setRevalidation] = useState<Revalidation>();
  const revalidationRef = useRef<Revalidation | undefined>(undefined);
  const resolvedScopeRef = useRef<EffectiveCompanyScope>({ kind: 'none' });
  const preferenceValid = rememberedSelection === 'ALL' || eligibleCompanies === undefined
    || (preferenceEligibleIds ? preferenceEligibleIds.has(rememberedSelection.companyId) : eligibleCompanies.some(c => c.id === rememberedSelection.companyId));
  useEffect(() => {
    if (preferenceValid) return;
    write(key, null);
    setRevokedKey(key);
  }, [key, preferenceValid]);
  const setSelection = useCallback((selection: CompanySelection) => {
    if (selection !== 'ALL' && !UUID.test(selection.companyId)) return;
    write(key, selection);
    setRevokedKey(undefined);
    revalidationRef.current = undefined;
    setRevalidation(undefined);
  }, [key]);
  const revokeSelection = useCallback((error?: unknown) => {
    const failedScope = resolvedScopeRef.current;
    if (failedScope.kind === 'none' || revalidationRef.current?.key === key) return;
    const failure: Revalidation = { key, scopeKey: failedScope.key, stage: 'refreshing' };
    revalidationRef.current = failure;
    setRevalidation(failure);
    setRevokedKey(key);
    // Uma falha só revalida empresas uma vez. O mesmo escopo não se rearma
    // automaticamente ao terminar o refetch (inclusive se companies falhar).
    const finish = () => {
      if (revalidationRef.current !== failure) return;
      const blocked: Revalidation = { ...failure, stage: 'blocked' };
      revalidationRef.current = blocked;
      setRevalidation(blocked);
    };
    void refreshCompanyAccess(client, error).then(
      finish, finish,
    );
  }, [client, key]);
  const retryScope = useCallback(() => {
    revalidationRef.current = undefined;
    setRevalidation(undefined);
  }, []);
  const eligible = eligibleCompanies ?? [];
  const selected = preferenceValid && rememberedSelection !== 'ALL' ? eligible.find(c => c.id === rememberedSelection.companyId) : undefined;
  const singular = selected ?? eligible[0];
  const filterSelection: CompanySelection = mode === 'single'
    ? (singular ? { companyId: singular.id } : 'ALL')
    : selected ? { companyId: selected.id } : 'ALL';
  // Links alteram somente o escopo da consulta. Um alvo explícito indisponível
  // não pode resolver outra empresa nem gravar a preferência da lista.
  const overrideEligible = selectionOverride && selectionOverride !== 'ALL'
    ? eligible.filter(company => company.id === selectionOverride.companyId) : eligible;
  const resolvedScope: EffectiveCompanyScope = eligibleCompanies === undefined ? { kind: 'none' }
    : resolveCompanyScope(selectionOverride ?? filterSelection, overrideEligible, mode);
  resolvedScopeRef.current = resolvedScope;
  const resolvedKey = resolvedScope.kind === 'none' ? 'none' : resolvedScope.key;
  useEffect(() => {
    if (revalidation?.key !== key || revalidation.stage !== 'blocked' || eligibleCompanies === undefined || revalidation.scopeKey === resolvedKey) return;
    revalidationRef.current = undefined;
    setRevalidation(undefined);
  }, [key, revalidation, resolvedKey, eligibleCompanies]);
  const scope: EffectiveCompanyScope = revalidation?.key === key ? { kind: 'none' } : resolvedScope;
  return { rememberedSelection, filterSelection, scope, setSelection, revokeSelection, retryScope,
    revalidationBlocked: revalidation?.key === key && revalidation.stage === 'blocked',
    announcement: revokedKey === key ? 'Algumas empresas não estão mais disponíveis. O filtro Empresa foi atualizado.' : '' };
};
