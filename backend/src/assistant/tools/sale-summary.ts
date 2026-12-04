// backend/src/assistant/tools/sale-summary.ts
import type { SaleCanceledCrmEffect, SaleConfirmedCrmEffect } from '../../crm/proposal-sale-link.js';
import { amount, cents } from '../../sales/sales-money.js';
import type { PatchMap } from './sale-patch.js';
import { brDate, money, paymentLabel } from './sale-support.js';

/** Espaço de uma operação de venda no resumo: deixa margem ao cabeçalho, ao rodapé e a outras operações nos 1.024 da Meta. */
export const SALE_LINE_BUDGET = 700;

type SaleHead = { customerNameSnapshot: string; soldOn: string | null; totalAmount: string; workOrderNumber: string | null; notes: string | null };
type ItemRow = { serviceNameSnapshot: string; quantity: string; unitPrice: string; discountAmount: string; descriptionSnapshot?: string | null };
type PartRow = { number: number; paymentMethod: string; amount: string; dueOn: string | null; initialReceivedOn: string | null };

export const shorten = (value: string, max: number) => value.length > max ? `${value.slice(0, max - 1)}…` : value;
/** "1.0000" → "1"; "1.5000" → "1,5". */
export const quantityText = (value: string) => Number(value).toLocaleString('pt-BR', { maximumFractionDigits: 4 });
/** Nomes curtos nas parcelas, para o resumo caber mesmo com 12 parcelas. */
export const installmentLabel = (method: string) => method === 'CREDIT_CARD' ? 'crédito' : method === 'DEBIT_CARD' ? 'débito' : paymentLabel(method);
export const itemText = (item: ItemRow, description?: string | null) =>
  `${item.serviceNameSnapshot} ${quantityText(item.quantity)} × ${money(item.unitPrice)}${item.discountAmount !== '0.00' ? ` (desconto ${money(item.discountAmount)})` : ''}${description ? ` — ${shorten(description, 80)}` : ''}`;
export const partText = (part: PartRow) =>
  `${part.number}) ${installmentLabel(part.paymentMethod)} ${money(part.amount)} ${part.initialReceivedOn ? `recebida em ${brDate(part.initialReceivedOn)}` : part.dueOn ? `vence em ${brDate(part.dueOn)}` : 'sem data'}`;

/**
 * Linha determinística da venda (criar_venda, criar_rascunho, confirmar_venda), no primeiro nível que couber em SALE_LINE_BUDGET:
 * 1) completo; 2) sem observações e com os itens contados; 3) nível 2 com as parcelas resumidas.
 */
export function saleLine(sale: SaleHead, items: ItemRow[], parts: PartRow[], descriptions: (string | null | undefined)[] = [], title = 'Venda') {
  const head = `${title} para ${sale.customerNameSnapshot}${sale.soldOn ? ` em ${brDate(sale.soldOn)}` : ' (sem data)'}`;
  const total = `Total ${money(sale.totalAmount)}`;
  const os = sale.workOrderNumber ? ` · OS ${sale.workOrderNumber}` : '';
  const detailedParts = parts.length ? `Parcelas: ${parts.map(partText).join('; ')}` : 'sem forma de pagamento';
  const firstDue = parts.map((part) => part.dueOn).filter((due): due is string => !!due).sort()[0];
  const sum = amount(parts.reduce((acc, part) => acc + cents(part.amount), 0n));
  const summedParts = parts.length ? `${parts.length} parcelas somando ${money(sum)}${firstDue ? ` (primeiro vencimento ${brDate(firstDue)})` : ''}` : 'sem forma de pagamento';
  const levels = [
    `${head}: ${items.map((item, index) => itemText(item, descriptions[index])).join('; ')} · ${total} · ${detailedParts}${os}${sale.notes ? ` · Obs.: ${shorten(sale.notes, 100)}` : ''}`,
    `${head}: ${items.length} serviços · ${total} · ${detailedParts}${os}`,
    `${head}: ${items.length} serviços · ${total} · ${summedParts}${os}`,
  ];
  return levels.find((line) => line.length <= SALE_LINE_BUDGET) ?? levels[2];
}

export const crmConfirmedLine = (effect: SaleConfirmedCrmEffect) =>
  `A proposta ${effect.proposalCode} passa a convertida${effect.opportunityWon ? ' e a negociação será marcada como ganha' : ''}.`;
export const crmCanceledLine = (effect: SaleCanceledCrmEffect) =>
  `A proposta ${effect.proposalCode} volta a ficar aceita${effect.opportunityReverted ? ' e a negociação volta para Qualificado' : ''}.`;

type DiffItem = ItemRow & { position: number };
type DiffSale = SaleHead & { customerId: string; items: DiffItem[]; installments: PartRow[] };
const dateText = (value: string | null, empty: string) => value ? brDate(value) : empty;
const partState = (part: PartRow) => part.initialReceivedOn ? `recebida em ${brDate(part.initialReceivedOn)}` : `vence ${dateText(part.dueOn, '(sem data)')}`;

/** Diferenças entre o gravado antes e depois (D-N9), na ordem: cabeçalho, itens, parcelas, total. As linhas são lidas do banco, nunca dos argumentos. */
export function describeSaleChanges(before: DiffSale, after: DiffSale, map: PatchMap): string[] {
  const lines: string[] = [];
  if (before.customerId !== after.customerId) {
    lines.push(before.customerNameSnapshot === after.customerNameSnapshot
      ? `Cliente: troca para outro cadastro de ${after.customerNameSnapshot} (mesmo nome)`
      : `Cliente: ${before.customerNameSnapshot} → ${after.customerNameSnapshot}`);
  }
  if (before.soldOn !== after.soldOn) lines.push(`Data: ${dateText(before.soldOn, '(vazia)')} → ${dateText(after.soldOn, '(vazia)')}`);
  if (before.workOrderNumber !== after.workOrderNumber) lines.push(`OS: ${before.workOrderNumber ?? '(vazio)'} → ${after.workOrderNumber ?? '(vazio)'}`);
  if (before.notes !== after.notes) lines.push(after.notes ? `Obs.: ${shorten(after.notes, 60)}` : 'Obs.: apagadas');

  const kept = new Set(map.items.flatMap((entry) => entry.from === null ? [] : [entry.from]));
  for (const entry of map.items) {
    const next = after.items.find((item) => item.position === entry.to)!;
    if (entry.from === null) { lines.push(`+ ${itemText(next)}`); continue; }
    const prev = before.items.find((item) => item.position === entry.from)!;
    const parts = [
      prev.quantity !== next.quantity ? `quantidade ${quantityText(prev.quantity)} → ${quantityText(next.quantity)}` : null,
      prev.unitPrice !== next.unitPrice ? `valor unitário ${money(prev.unitPrice)} → ${money(next.unitPrice)}` : null,
      prev.discountAmount !== next.discountAmount ? `desconto ${money(prev.discountAmount)} → ${money(next.discountAmount)}` : null,
      (prev.descriptionSnapshot ?? null) !== (next.descriptionSnapshot ?? null) ? 'descrição alterada' : null,
    ].filter(Boolean);
    if (parts.length) lines.push(`Item ${entry.from} (${prev.serviceNameSnapshot}): ${parts.join('; ')}`);
  }
  for (const prev of before.items) if (!kept.has(prev.position)) lines.push(`− item ${prev.position} (${prev.serviceNameSnapshot})`);

  const keptParts = new Set(map.installments.flatMap((entry) => entry.from === null ? [] : [entry.from]));
  for (const entry of map.installments) {
    const next = after.installments.find((part) => part.number === entry.to)!;
    if (entry.from === null) { lines.push(`+ parcela ${partText(next).replace(/^\d+\) /, '')}`); continue; }
    const prev = before.installments.find((part) => part.number === entry.from)!;
    const bothPending = !prev.initialReceivedOn && !next.initialReceivedOn;
    const parts = [
      partState(prev) !== partState(next) ? (bothPending ? `vence ${dateText(prev.dueOn, '(sem data)')} → ${dateText(next.dueOn, '(sem data)')}` : `${partState(prev)} → ${partState(next)}`) : null,
      prev.amount !== next.amount ? `valor ${money(prev.amount)} → ${money(next.amount)}` : null,
      prev.paymentMethod !== next.paymentMethod ? `${installmentLabel(prev.paymentMethod)} → ${installmentLabel(next.paymentMethod)}` : null,
    ].filter(Boolean);
    if (parts.length) lines.push(`Parcela ${entry.from}: ${parts.join('; ')}`);
  }
  for (const prev of before.installments) if (!keptParts.has(prev.number)) lines.push(`− parcela ${prev.number} (${installmentLabel(prev.paymentMethod)} ${money(prev.amount)})`);

  if (before.totalAmount !== after.totalAmount) lines.push(`Total: ${money(before.totalAmount)} → ${money(after.totalAmount)}`);
  return lines;
}
