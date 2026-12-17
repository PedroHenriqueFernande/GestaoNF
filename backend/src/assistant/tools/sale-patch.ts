// backend/src/assistant/tools/sale-patch.ts
import { BadRequestException } from '@nestjs/common';
import { z } from 'zod';
import { amount, cents, quantityUnits } from '../../sales/sales-money.js';
import type { SaleDetail } from '../../sales/sales.service.js';
import { initialReceiptSchema, type UpdateConfirmedSaleInput, type UpdateSaleInput } from '../../sales/sales.schemas.js';
import { itemCriacao, parcelaCriacao } from './sale-operations.js';
import { isoDate, orderNumber, PAYMENT_METHODS, PAYMENT_NAMES, toMoney, toQuantity } from './sale-support.js';

const itemMudanca = z.object({ item: z.number().int().positive(), quantidade: z.string().optional(), valor_unitario: z.string().optional(),
  desconto: z.string().optional(), descricao: z.string().trim().min(1).max(2000).optional() }).strict();
const parcelaMudanca = z.object({ parcela: z.number().int().positive(), forma: z.enum(PAYMENT_NAMES).optional(), valor: z.string().optional(),
  vencimento: isoDate.optional(), recebida_em: isoDate.optional() }).strict();

/** Mudanças pedidas pelo modelo (campo ausente = não muda; null em os/observacoes apaga). */
export const patchArgs = z.object({
  numero_pedido: orderNumber,
  cliente_id: z.uuid().optional(),
  data: isoDate.optional(),
  os: z.string().trim().min(1).max(40).nullable().optional(),
  observacoes: z.string().trim().min(1).max(2000).nullable().optional(),
  itens: z.object({ incluir: z.array(itemCriacao).max(20).optional(), alterar: z.array(itemMudanca).max(20).optional(), remover: z.array(z.number().int().positive()).max(100).optional() }).strict().optional(),
  parcelas: z.object({ incluir: z.array(parcelaCriacao).max(12).optional(), alterar: z.array(parcelaMudanca).max(12).optional(), remover: z.array(z.number().int().positive()).max(100).optional() }).strict().optional(),
}).strict();
export type PatchArgs = z.output<typeof patchArgs>;

type Item = SaleDetail['items'][number];
type Part = SaleDetail['installments'][number];
export type PatchSource = Pick<SaleDetail, 'status' | 'orderCode' | 'customerId' | 'soldOn' | 'workOrderNumber' | 'notes' | 'fiscalSeriesId'> & {
  items: Array<Pick<Item, 'id' | 'position' | 'serviceId' | 'quantity' | 'unitPrice' | 'discountAmount' | 'descriptionSnapshot' | 'performedOn'
    | 'inssRatePercentOverride' | 'inssMaterialsAmount' | 'inssEquipmentAmount' | 'inssHospitalCleaning' | 'inssContractItemized'> & { taxSnapshot: { profileId?: string } | null }>;
  installments: Array<Pick<Part, 'id' | 'number' | 'paymentMethod' | 'amount' | 'dueOn' | 'initialReceivedOn'>>;
};
export type PatchMap = { items: Array<{ from: number | null; to: number }>; installments: Array<{ from: number | null; to: number }> };
export type SalePatch = { map: PatchMap; dependsOnDiscountPermission: boolean } & (
  | { kind: 'DRAFT'; input: Omit<UpdateSaleInput, 'expectedVersion'> }
  | { kind: 'CONFIRMED'; input: Omit<UpdateConfirmedSaleInput, 'expectedVersion'> }
);

function proportionalDiscount(item: Pick<Item, 'discountAmount' | 'quantity'>, quantity: string): string {
  const previousUnits = quantityUnits(item.quantity);
  const nextUnits = quantityUnits(quantity);
  // Assim como no Portal, o desconto omitido fica limitado pelo total anterior e pelo valor por unidade.
  return nextUnits < previousUnits
    ? amount(cents(item.discountAmount) * nextUnits / previousUnits)
    : item.discountAmount;
}

/** Confere números citados: existem no pedido e aparecem uma vez só entre alterar e remover. */
function checkNumbers(code: string, existing: Set<number>, numbers: number[], noun: 'o item' | 'a parcela') {
  const seen = new Set<number>();
  for (const n of numbers) {
    if (!existing.has(n)) throw new BadRequestException(`O pedido ${code} não tem ${noun} ${n}.`);
    if (seen.has(n)) {
      const [article, pronoun] = noun === 'o item' ? ['O item', 'ele'] : ['A parcela', 'ela'];
      throw new BadRequestException(`${article} ${n} aparece mais de uma vez nas mudanças; diga só o que deve acontecer com ${pronoun}.`);
    }
    seen.add(n);
  }
}

/**
 * Lugar único (D-N3) que transforma as mudanças pedidas na entrada completa do domínio.
 * Preserva tudo o que não foi citado: série fiscal (inclusive inativa ou nula), OS, observações, anexos (attachmentIds ausente),
 * ids na venda confirmada e, no rascunho, regra tributária, descrição e data de execução, como o editor do site (SaleEditor.tsx:88).
 */
export function applySalePatch(before: PatchSource, args: PatchArgs, { canChangePrice }: { canChangePrice: boolean } = { canChangePrice: true }): SalePatch {
  const code = before.orderCode;
  const confirmed = before.status === 'CONFIRMED';
  const lists = [args.itens?.incluir, args.itens?.alterar, args.itens?.remover, args.parcelas?.incluir, args.parcelas?.alterar, args.parcelas?.remover];
  if (args.cliente_id === undefined && args.data === undefined && args.os === undefined && args.observacoes === undefined && !lists.some((list) => list?.length)) {
    throw new BadRequestException(`Diga o que deve mudar no pedido ${code}.`);
  }
  const sortedItems = [...before.items].sort((a, b) => a.position - b.position);
  const sortedParts = [...before.installments].sort((a, b) => a.number - b.number);
  checkNumbers(code, new Set(sortedItems.map((i) => i.position)), [...(args.itens?.alterar ?? []).map((c) => c.item), ...(args.itens?.remover ?? [])], 'o item');
  checkNumbers(code, new Set(sortedParts.map((p) => p.number)), [...(args.parcelas?.alterar ?? []).map((c) => c.parcela), ...(args.parcelas?.remover ?? [])], 'a parcela');

  const map: PatchMap = { items: [], installments: [] };
  const itemChanges = new Map((args.itens?.alterar ?? []).map((change) => [change.item, change]));
  const removedItems = new Set(args.itens?.remover ?? []);
  const items: UpdateConfirmedSaleInput['items'] = [];
  let dependsOnDiscountPermission = false;
  for (const item of sortedItems) {
    if (removedItems.has(item.position)) continue;
    const change = itemChanges.get(item.position);
    const quantity = change?.quantidade !== undefined ? toQuantity(change.quantidade) : item.quantity;
    const unitPrice = change?.valor_unitario !== undefined ? toMoney(change.valor_unitario, 'valor unitário') : item.unitPrice;
    const scaledDiscount = change?.desconto === undefined && change?.quantidade !== undefined
      ? proportionalDiscount(item, quantity)
      : item.discountAmount;
    if (scaledDiscount !== item.discountAmount) dependsOnDiscountPermission = true;
    const discountAmount = change?.desconto !== undefined ? toMoney(change.desconto, 'desconto')
      : canChangePrice ? item.discountAmount : scaledDiscount;
    const fields = { serviceId: item.serviceId, quantity, unitPrice, discountAmount, description: change?.descricao ?? item.descriptionSnapshot };
    items.push(confirmed
      ? { ...fields, id: item.id }
      // RN14: o rascunho é regravado a cada salvamento; o Nero não altera o INSS (D15), então reenvia os cinco campos guardados.
      : { ...fields, taxProfileId: item.taxSnapshot?.profileId ?? null, performedOn: item.performedOn,
        inssRatePercent: item.inssRatePercentOverride, inssMaterialsAmount: item.inssMaterialsAmount, inssEquipmentAmount: item.inssEquipmentAmount,
        inssHospitalCleaning: item.inssHospitalCleaning, inssContractItemized: item.inssContractItemized });
    map.items.push({ from: item.position, to: items.length });
  }
  for (const added of args.itens?.incluir ?? []) {
    items.push({ serviceId: added.servico_id, quantity: toQuantity(added.quantidade), unitPrice: toMoney(added.valor_unitario, 'valor unitário'),
      discountAmount: added.desconto ? toMoney(added.desconto, 'desconto') : '0.00', ...(added.descricao ? { description: added.descricao } : {}) });
    map.items.push({ from: null, to: items.length });
  }

  const partChanges = new Map((args.parcelas?.alterar ?? []).map((change) => [change.parcela, change]));
  const removedParts = new Set(args.parcelas?.remover ?? []);
  const installments: UpdateConfirmedSaleInput['installments'] = [];
  for (const part of sortedParts) {
    if (removedParts.has(part.number)) continue;
    const change = partChanges.get(part.number);
    if (change?.vencimento && change.recebida_em) throw new BadRequestException(`Na parcela ${part.number}, informe o vencimento ou a data em que foi recebida (só um dos dois).`);
    if (confirmed && change?.recebida_em) throw new BadRequestException('Para registrar o pagamento de uma parcela de pedido confirmado, use a baixa.');
    const receivedOn = change?.recebida_em ?? (change?.vencimento ? null : part.initialReceivedOn);
    const dueOn = change?.vencimento ?? (change?.recebida_em ? null : part.dueOn);
    const paymentMethod = change?.forma ? PAYMENT_METHODS[change.forma] : initialReceiptSchema.shape.paymentMethod.parse(part.paymentMethod);
    const base = {
      ...(confirmed ? { id: part.id } : {}),
      paymentMethod,
      amount: change?.valor !== undefined ? toMoney(change.valor, `valor da parcela ${part.number}`) : part.amount,
    };
    installments.push(receivedOn ? { ...base, receivedOn } : { ...base, dueOn: isoDate.parse(dueOn) });
    map.installments.push({ from: part.number, to: installments.length });
  }
  for (const [index, added] of (args.parcelas?.incluir ?? []).entries()) {
    const { recebida_em: receivedOn, vencimento: dueOn } = added;
    const base = { paymentMethod: PAYMENT_METHODS[added.forma], amount: toMoney(added.valor, `valor da parcela nova ${index + 1}`) };
    if (receivedOn && !dueOn) {
      installments.push({ ...base, receivedOn });
    } else if (dueOn && !receivedOn) {
      installments.push({ ...base, dueOn });
    } else {
      throw new BadRequestException(`Na parcela nova ${index + 1}, informe o vencimento ou a data em que já foi recebida (só um dos dois).`);
    }
    map.installments.push({ from: null, to: installments.length });
  }
  if (confirmed && (!items.length || !installments.length)) throw new BadRequestException('Um pedido confirmado precisa de pelo menos um serviço e uma parcela.');

  const header = {
    customerId: args.cliente_id ?? before.customerId,
    fiscalSeriesId: before.fiscalSeriesId,
    workOrderNumber: args.os === undefined ? before.workOrderNumber : args.os,
    notes: args.observacoes === undefined ? before.notes : args.observacoes,
  };
  const soldOn = args.data ?? before.soldOn;
  return confirmed
    ? { kind: 'CONFIRMED', input: { ...header, soldOn: isoDate.parse(soldOn), items, installments }, map, dependsOnDiscountPermission }
    : { kind: 'DRAFT', input: { ...header, soldOn, items, installments }, map, dependsOnDiscountPermission };
}
