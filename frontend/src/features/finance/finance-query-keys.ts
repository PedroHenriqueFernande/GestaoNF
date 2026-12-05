import type { FinanceLedgerFilters } from '../../api/finance-manual.types';

export const financeOverviewKey = (userId: string, companyIds: readonly string[], filters: FinanceLedgerFilters, cursor: string | null) =>
  ['finance-ledger-overview', userId, [...companyIds].sort(), filters, cursor] as const;
export const financeOverviewSummaryKey = (userId: string, companyIds: readonly string[], filters: FinanceLedgerFilters) =>
  ['finance-ledger-overview-summary', userId, [...companyIds].sort(), filters] as const;

export function isFinanceOverviewFor(key: readonly unknown[], userId: string, companyId: string): boolean {
  const [kind, owner, companyIds] = key;
  return owner === userId && (kind === 'finance-ledger-overview' || kind === 'finance-ledger-overview-summary')
    && Array.isArray(companyIds) && companyIds.includes(companyId);
}
