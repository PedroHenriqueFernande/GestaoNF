import { canOpenScreen } from '@gestaonf/permissions';
import type { Sale } from '../../api/client';
import type { PermissionView } from '../permissions/usePermissions';

export type SaleActions = Readonly<{ edit: boolean; remove: boolean; discard: boolean; finance: boolean }>;

export const noSaleActions: SaleActions = { edit: false, remove: false, discard: false, finance: false };

/** O descarte do próprio rascunho pede Criar vendas. O de outra pessoa pede Excluir venda. */
export function saleActions(sale: Pick<Sale, 'status' | 'createdByUserId'>, access: Pick<PermissionView, 'can' | 'viewer'>, userId: string): SaleActions {
  if (sale.status === 'CANCELED') return noSaleActions;
  const draft = sale.status === 'DRAFT';
  return {
    edit: access.can(draft ? 'sales.create' : 'sales.edit'),
    remove: !draft && access.can('sales.delete'),
    discard: draft && access.can(sale.createdByUserId === userId ? 'sales.create' : 'sales.delete'),
    // O Financeiro só lista parcelas de vendas confirmadas.
    finance: sale.status === 'CONFIRMED' && canOpenScreen(access.viewer, 'finance'),
  };
}

/** Abre o Financeiro na empresa da venda, filtrado pelo pedido (lido uma vez pelo FinancePage). */
export function saleFinancePath(orderCode: string): string {
  return `/financeiro?pedido=${encodeURIComponent(orderCode)}`;
}
