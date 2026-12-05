import type { FinanceFilters, FinancePayment, FinanceSale, FinanceSummary } from './client';

export type ManualEntryType = 'REVENUE' | 'EXPENSE';
export type FinanceLedgerFilters = Omit<FinanceFilters, 'dateBasis'> & {
  dateBasis: 'POSTED' | 'DUE' | 'RECEIPT';
  type: 'ALL' | ManualEntryType;
};

type LedgerGroup = {
  groupId: string; enteredAt: string; postedOn: string; customerId: string; customerName: string;
  totalAmount: string; paidAmount: string; remainingAmount: string;
};

export type FinanceManualPayment = Pick<FinancePayment, 'installmentId' | 'number' | 'originalAmount' | 'paidAmount' | 'remainingAmount' | 'isOverdue' | 'matchesFilter'> & {
  dueOn: string; settlement: 'PENDING' | 'PAID'; liveMovementId: string | null; settledOn: string | null;
};

export type FinanceLedgerGroup = (LedgerGroup & FinanceSale & { kind: 'SALE'; type: 'REVENUE' }) | (LedgerGroup & {
  kind: 'MANUAL'; type: ManualEntryType; entryId: string; installmentCount: number; installments: FinanceManualPayment[];
});

export type FinanceLedgerList = { items: FinanceLedgerGroup[]; nextCursor: string | null; limit: number };
export type FinanceLedgerTotals = Omit<FinanceSummary, 'saleCount'>;
export type FinanceLedgerSummary = { revenue: FinanceLedgerTotals; expense: FinanceLedgerTotals };
export type FinanceOverviewGroup = FinanceLedgerGroup & { companyId: string; companyToday: string };
export type FinanceLedgerOverviewList = Omit<FinanceLedgerList, 'items'> & { items: FinanceOverviewGroup[]; companyIds: string[] };
export type FinanceLedgerOverviewSummary = FinanceLedgerSummary & { companyIds: string[] };

export type ManualEntryInput = {
  customerId: string; type: ManualEntryType; totalAmount: string; installmentCount: number;
  postedOn: string; firstDueOn: string; notes?: string; settledOn?: string;
};

export type ManualEntryResult = { entryId: string; installmentIds: string[] };
export type ManualMovementResult = { entryId: string; installmentId: string; movementId: string };
export type ManualMovement = {
  id: string; kind: 'SETTLEMENT' | 'REVERSAL'; amount: string; effectiveOn: string;
  createdByUserId: string; recordedAt: string; reversesMovementId: string | null; reason: string | null;
};

export type ManualInstallment = {
  companyId: string; companyName: string; installmentId: string; entryId: string; number: number; installmentCount: number;
  type: ManualEntryType; customerId: string; customerName: string; amount: string;
  postedOn: string; dueOn: string; notes: string | null; settlement: 'PENDING' | 'PAID'; isOverdue: boolean;
  liveMovementId: string | null; createdAt: string; createdByUserId: string; movements: ManualMovement[];
};
