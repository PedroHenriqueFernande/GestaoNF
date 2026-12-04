import { amount, cents, itemAmounts } from './sales-money.js';

/** Pendência da confirmação. O caminho segue o formato de parseInput. */
export type ConfirmationIssue = { code: string; path: string; message: string };

export type ConfirmationFacts = {
  customerActive: boolean;
  soldOn: string | null;
  totals: { subtotalAmount: string; discountAmount: string; totalAmount: string };
  items: Array<{
    serviceActive: boolean;
    serviceName: string;
    quantity: string;
    unitPrice: string;
    discountAmount: string;
    grossAmount: string;
    totalAmount: string;
  }>;
  installments: Array<{ id: string; amount: string; initialReceivedOn: string | null }>;
  initialReceipts: Array<{ installmentId: string; amount: string; receivedOn: string }>;
};

const currency = new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' });
const brl = (value: bigint) => currency.format(Number(value) / 100);
export const installmentsSumMismatchMessage = (distributed: bigint, total: bigint) =>
  `A soma das formas de pagamento (${brl(distributed)}) precisa ser igual ao total (${brl(total)}).`;

function recalculated(item: ConfirmationFacts['items'][number]) {
  try {
    return itemAmounts(item.quantity, item.unitPrice, item.discountAmount);
  } catch {
    return null;
  }
}

/** Avalia as regras de negócio da confirmação e devolve as pendências na ordem do formulário. */
export function confirmationIssues(facts: ConfirmationFacts): ConfirmationIssue[] {
  const issues: ConfirmationIssue[] = [];
  const add = (code: string, path: string, message: string) => { issues.push({ code, path, message }); };
  if (!facts.customerActive) add('CUSTOMER_INACTIVE', 'customerId', 'Escolha um cliente ativo.');
  if (!facts.soldOn) add('SOLD_ON_REQUIRED', 'soldOn', 'Informe a data da venda.');
  if (!facts.items.length) add('ITEMS_REQUIRED', 'items', 'Adicione pelo menos um serviço.');

  let subtotal = 0n;
  let discount = 0n;
  for (const [index, item] of facts.items.entries()) {
    if (!item.serviceActive) add('SERVICE_INACTIVE', `items.${index}`, `O serviço ${item.serviceName} está inativo.`);
    // Q3: o preço unitário precisa ser maior que zero para confirmar.
    if (cents(item.unitPrice) <= 0n) {
      add('ITEM_PRICE_REQUIRED', `items.${index}.unitPrice`, `Informe o valor unitário de ${item.serviceName}.`);
    }
    const calculated = recalculated(item);
    if (!calculated || calculated.grossAmount !== item.grossAmount || calculated.totalAmount !== item.totalAmount) {
      add('ITEM_AMOUNT_INCONSISTENT', `items.${index}`, `Revise os valores de ${item.serviceName}.`);
    }
    subtotal += cents(item.grossAmount);
    discount += cents(item.discountAmount);
  }
  const { subtotalAmount, discountAmount, totalAmount } = facts.totals;
  if (amount(subtotal) !== subtotalAmount || amount(discount) !== discountAmount || amount(subtotal - discount) !== totalAmount) {
    add('TOTALS_INCONSISTENT', 'items', 'Os totais do pedido estão inconsistentes. Altere um campo para salvar de novo.');
  }
  const total = cents(totalAmount);
  if (facts.items.length && total <= 0n) add('TOTAL_NOT_POSITIVE', 'items', 'O total do pedido deve ser maior que zero.');

  if (!facts.installments.length) {
    add('INSTALLMENTS_REQUIRED', 'installments', 'Adicione pelo menos uma forma de pagamento.');
  } else {
    const distributed = facts.installments.reduce((sum, part) => sum + cents(part.amount), 0n);
    if (distributed !== total) {
      add('INSTALLMENTS_SUM_MISMATCH', 'installments', installmentsSumMismatchMessage(distributed, total));
    }
  }

  const matched = new Set<string>();
  for (const receipt of facts.initialReceipts) {
    const index = facts.installments.findIndex(part => part.id === receipt.installmentId);
    const part = facts.installments[index];
    if (!part || matched.has(part.id) || receipt.amount !== part.amount || !part.initialReceivedOn || receipt.receivedOn !== part.initialReceivedOn) {
      add('INITIAL_RECEIPT_INVALID', index >= 0 ? `installments.${index}` : 'installments',
        'Um recebimento informado não corresponde à forma de pagamento salva. Recarregue o pedido.');
      continue;
    }
    matched.add(part.id);
  }
  for (const [index, part] of facts.installments.entries()) {
    if (part.initialReceivedOn && !matched.has(part.id)) {
      add('INITIAL_RECEIPT_MISSING', `installments.${index}`, `Confirme o recebimento ${index + 1}, marcado como já recebido.`);
    }
  }
  return issues;
}
