import { useQuery } from '@tanstack/react-query';
import { createContext } from 'react';
import { canOpenScreen, closure, type PermissionKey, type ScreenId, type ScreenViewer } from '@gestaonf/permissions';
import { api, type Company } from '../../api/client';

/** Bloqueia interação com operações preservadas após revogação do contexto legado. */
export const WorkspaceAccessRevoked = createContext(false);

export type PermissionView = Readonly<{
  accountOwner: boolean;
  viewer: ScreenViewer;
  can: (key: PermissionKey) => boolean;
  /** Verdadeiro só se todas as empresas informadas têm a chave (visão combinada). */
  canInAll: (key: PermissionKey, companyIds: readonly string[]) => boolean;
}>;

/** Permissões efetivas de uma empresa, derivadas de ['companies'] (Spec 8.4). Sem estado próprio. */
export function permissionView(companies: readonly Company[] | undefined, companyId: string | undefined): PermissionView {
  const company = companies?.find((item) => item.id === companyId);
  const viewer: ScreenViewer = { accountOwner: company?.accountOwner ?? false, permissions: new Set(company?.permissions ?? []) };
  return {
    accountOwner: viewer.accountOwner, viewer,
    can: (key) => viewer.permissions.has(key),
    canInAll: (key, ids) => ids.length > 0 && ids.every((id) => companies?.find((item) => item.id === id)?.permissions.includes(key) ?? false),
  };
}

export function usePermissions(companyId: string | undefined): PermissionView {
  const companies = useQuery({ queryKey: ['companies'], queryFn: api.companies });
  return permissionView(companies.data, companyId);
}

export function anyCompanyCanOpen(companies: readonly Company[], screen: ScreenId) {
  return companies.some(company => canOpenScreen(permissionView(companies, company.id).viewer, screen));
}

export function companiesWithPermissions(companies: readonly Company[], permissions: readonly PermissionKey[]) {
  return companies.filter(company => permissions.every(key => company.permissions.includes(key)));
}

export function quickActionCompanies(companies: readonly Company[], screen: ScreenId, requires: PermissionKey) {
  return companiesWithPermissions(companies, [...closure([requires])])
    .filter(company => canOpenScreen(permissionView(companies, company.id).viewer, screen));
}

const SHORTCUT_PERMISSIONS: Partial<Record<ScreenId, PermissionKey>> = {
  sales: 'sales.create', customers: 'customers.create', proposals: 'proposals.manage',
};

/** Um alvo explícito de criação nunca usa o fallback da lista. */
export function creationShortcutTarget(params: URLSearchParams, companies: readonly Company[], screen: ScreenId):
  { kind: 'none' } | { kind: 'unavailable' } | { kind: 'company'; companyId: string } {
  if (params.get('novo') !== '1' || params.get('origem') !== 'atalho') return { kind: 'none' };
  const requires = SHORTCUT_PERMISSIONS[screen];
  const target = requires ? quickActionCompanies(companies, screen, requires).find(company => company.id === params.get('empresa')) : undefined;
  return target ? { kind: 'company', companyId: target.id } : { kind: 'unavailable' };
}

const UUID = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;

/** Um formulário sozinho filtra a visão atual. Com empresa, o link exige acesso a Leads nessa empresa. */
export function crmFormTarget(params: URLSearchParams, companies: readonly Company[] | undefined) {
  const formId = params.get('formulario');
  if (!formId || !UUID.test(formId)) return null;
  if (!params.has('empresa')) return { formId };
  const companyId = params.get('empresa');
  if (!companyId || !UUID.test(companyId) || !permissionView(companies, companyId).can('crm.access')) return null;
  return { formId, companyId };
}

/** Um link de revisão pode escolher outra empresa vinculada que permita abrir Vendas. */
export function salesReviewTarget(params: URLSearchParams, companies: readonly Company[] | undefined, activeCompanyId?: string) {
  const id = params.get('editar');
  const companyId = params.get('empresa') ?? activeCompanyId;
  if (!id || !UUID.test(id) || !companyId || !canOpenScreen(permissionView(companies, companyId).viewer, 'sales')) return null;
  return { id, companyId };
}
