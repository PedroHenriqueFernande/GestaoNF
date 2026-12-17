import type { KeyboardEvent } from 'react';
import type { PaymentMethod, SaleDetail, SaleInput, SaleInstallmentInput, SaleItemInput, TaxSnapshot } from '../../api/client';

export type ItemLine = { key: string; id?: string; serviceId: string; name: string; taxProfileId?: string | null; taxSnapshot?: TaxSnapshot | null; description?: string | null; performedOn?: string | null; quantity: string; unitPrice: string; discountAmount: string; discountPercent: string; discountBasis: 'AMOUNT' | 'PERCENT'; referencePrice: string | null; referenceDiscount: Readonly<{ amount: string; quantity: string }> | null;
  /** Retenção de INSS do item (Spec Anexo IV D4, D7). Percentual vazio usa o do controle tributário; os demais têm padrão e vão sempre no payload (RN14). */
  inssRatePercent: string | null; inssMaterialsAmount: string; inssEquipmentAmount: string; inssHospitalCleaning: boolean; inssContractItemized: boolean;
  /** Dados do serviço escolhido na tela, para decidir o que mostrar. Itens carregados do servidor usam o código gravado no item. */
  simplesActivityCode?: string | null; nationalTaxCode?: string | null };
/** Padrões da retenção de INSS: o que a tela envia para os itens fora da categoria 14 (nunca '0', que a RN13 recusa fora da 14). */
export const NO_INSS = { inssRatePercent: null, inssMaterialsAmount: '0.00', inssEquipmentAmount: '0.00', inssHospitalCleaning: false, inssContractItemized: false } as const;
/** '11.0000' vira '11'; '3.5000' vira '3.5'. */
export const trimRate = (value: string | null | undefined) => value == null ? null : value.includes('.') ? value.replace(/0+$/, '').replace(/\.$/, '') : value;
/** `touched`: a linha foi alterada nesta sessão do editor. Linha nova nunca tocada não é enviada (Plan, item 1). */
export type PaymentLine = { key: string; id?: string; paycode?: string | null; hasHistory?: boolean; initiallyPaid?: boolean; paidAmount?: string; paymentMethod: PaymentMethod; amount: string; dueOn: string; state: 'PAID' | 'PENDING'; receivedOn: string; touched?: boolean };

export const today = () => new Intl.DateTimeFormat('sv-SE', { year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
export const money = (value: string) => Number(value.replace(',', '.'));
export const fixed = (value: string, places: number) => Number.isFinite(money(value)) && money(value) >= 0 ? money(value).toFixed(places) : null;
export const grossCents = (line: Pick<ItemLine, 'quantity' | 'unitPrice'>) => {
  const gross = Math.round(money(line.quantity) * money(line.unitPrice) * 100);
  return Number.isFinite(gross) ? gross : 0;
};
export const discountCents = (value: string) => Math.round(money(value || '0') * 100);
export const discountPercent = (amount: string, gross: number) => gross > 0 && Number.isFinite(discountCents(amount)) ? (discountCents(amount) / gross * 100).toFixed(2) : '0.00';
export const lineTotalCents = (line: ItemLine) => Math.max(0, grossCents(line) - discountCents(line.discountAmount));

/** Ids dos campos: o indicador e as pendências da confirmação levam o foco até eles. */
export const fieldIds = {
  customer: 'sale-customer-input', soldOn: 'sale-sold-on', taxRule: 'sale-tax-rule', service: 'sale-service-input', addPayment: 'sale-add-payment',
  quantity: (key: string) => `sale-item-${key}-quantity`, unitPrice: (key: string) => `sale-item-${key}-unit-price`,
  inssRate: (key: string) => `sale-item-${key}-inss-rate`, inssMaterials: (key: string) => `sale-item-${key}-inss-materials`, inssEquipment: (key: string) => `sale-item-${key}-inss-equipment`,
  discountAmount: (key: string) => `sale-item-${key}-discount-amount`, discountPercent: (key: string) => `sale-item-${key}-discount-percent`,
  amount: (key: string) => `sale-payment-${key}-amount`, dueOn: (key: string) => `sale-payment-${key}-due-on`, receivedOn: (key: string) => `sale-payment-${key}-received-on`,
} as const;

export type FieldIssue = { fieldId: string; label: string };
export type DraftForm = { customerId: string; soldOn: string; fiscalSeriesId?: string | null; workOrderNumber: string; notes: string; attachmentIds?: string[]; items: ItemLine[]; payments: PaymentLine[]; taxRuleInvalid: boolean };
export type DraftRequest =
  | { kind: 'empty'; dirty?: boolean }
  | { kind: 'needs-customer' }
  | { kind: 'invalid'; issue: FieldIssue }
  | { kind: 'denied' }
  | { kind: 'ready'; input: SaleInput; itemKeys: string[]; paymentKeys: string[] };

const QUANTITY = /^(?:0|[1-9]\d{0,10})\.\d{4}$/;
const MONEY = /^(?:0|[1-9]\d{0,12})\.\d{2}$/;
/** Texto do campo no formato da API, ou `null` se vazio, negativo, não numérico ou acima do limite do servidor. */
function normalized(value: string, places: number, pattern: RegExp) {
  const match = /^(\d*)(?:[.,](\d*))?$/.exec(value.trim());
  if (!match || !(match[1] || match[2]) || (match[2]?.length ?? 0) > places) return null;
  const integer = match[1].replace(/^0+(?=\d)/, '') || '0';
  const text = `${integer}.${(match[2] ?? '').padEnd(places, '0')}`;
  return pattern.test(text) ? text : null;
}
const units = (value: string) => BigInt(value.replace('.', ''));
/** Bruto exato, com o mesmo arredondamento do servidor (`itemAmounts`). */
const exactGrossCents = (quantity: string, unitPrice: string) => (units(quantity) * units(unitPrice) + 5000n) / 10000n;

/** Os cinco campos de INSS de uma linha já validada (a tela valida antes de montar o payload). */
export function inssPayload(line: ItemLine) {
  const result = inssFields(line);
  if ('issue' in result) throw new Error('Retenção de INSS inválida.');
  return result;
}

/** Os cinco campos de INSS no formato da API. Percentual 0 a 11 com até 4 casas (vazio usa o do controle); valores em reais com 2 casas. */
export function inssFields(line: ItemLine): { inssRatePercent: string | null; inssMaterialsAmount: string; inssEquipmentAmount: string; inssHospitalCleaning: boolean; inssContractItemized: boolean } | { issue: FieldIssue } {
  const rateText = (line.inssRatePercent ?? '').trim().replace(',', '.');
  const inssRatePercent = rateText === '' ? null : /^(?:0|[1-9]\d?)(?:\.\d{1,4})?$/.test(rateText) && Number(rateText) <= 11 ? rateText : undefined;
  if (inssRatePercent === undefined) return { issue: { fieldId: fieldIds.inssRate(line.key), label: `percentual de INSS de ${line.name}` } };
  const inssMaterialsAmount = normalized(line.inssMaterialsAmount || '0', 2, MONEY);
  if (!inssMaterialsAmount) return { issue: { fieldId: fieldIds.inssMaterials(line.key), label: `materiais de ${line.name}` } };
  const inssEquipmentAmount = normalized(line.inssEquipmentAmount || '0', 2, MONEY);
  if (!inssEquipmentAmount) return { issue: { fieldId: fieldIds.inssEquipment(line.key), label: `equipamentos de ${line.name}` } };
  return { inssRatePercent, inssMaterialsAmount, inssEquipmentAmount, inssHospitalCleaning: line.inssHospitalCleaning, inssContractItemized: line.inssContractItemized };
}

function itemInput(line: ItemLine): { input: SaleItemInput } | { issue: FieldIssue } {
  const quantity = normalized(line.quantity, 4, QUANTITY);
  if (!quantity || units(quantity) <= 0n) return { issue: { fieldId: fieldIds.quantity(line.key), label: `quantidade de ${line.name}` } };
  const unitPrice = normalized(line.unitPrice, 2, MONEY);
  // Q3: para aceitar valor unitário zero, troque "<= 0n" por "< 0n" aqui e na Task 5.
  if (!unitPrice || units(unitPrice) <= 0n) return { issue: { fieldId: fieldIds.unitPrice(line.key), label: `valor unitário de ${line.name}` } };
  const percent = money(line.discountPercent || '0');
  if (!Number.isFinite(percent) || percent < 0 || percent > 100) return { issue: { fieldId: fieldIds.discountPercent(line.key), label: `desconto percentual de ${line.name}` } };
  const discountAmount = normalized(line.discountAmount || '0', 2, MONEY);
  if (!discountAmount || units(discountAmount) > exactGrossCents(quantity, unitPrice)) return { issue: { fieldId: fieldIds.discountAmount(line.key), label: `desconto em reais de ${line.name}` } };
  // Retenção de INSS (RN13, RN14): sempre os cinco campos.
  const inss = inssFields(line);
  if ('issue' in inss) return { issue: inss.issue };
  if (units(inss.inssMaterialsAmount) + units(inss.inssEquipmentAmount) > exactGrossCents(quantity, unitPrice) - units(discountAmount))
    return { issue: { fieldId: fieldIds.inssMaterials(line.key), label: `materiais e equipamentos de ${line.name} (não podem passar do valor do serviço)` } };
  return { input: { serviceId: line.serviceId, ...(line.taxProfileId !== undefined ? { taxProfileId: line.taxProfileId } : {}), quantity, unitPrice, discountAmount,
    ...inss,
    ...(line.description !== undefined ? { description: line.description } : {}), ...(line.performedOn !== undefined ? { performedOn: line.performedOn } : {}) } };
}

function paymentInput(line: PaymentLine, index: number): { input: SaleInstallmentInput } | { issue: FieldIssue } | null {
  if (!line.touched && !line.id) return null;
  const number = index + 1;
  const amount = normalized(line.amount, 2, MONEY);
  if (!amount || units(amount) <= 0n) return { issue: { fieldId: fieldIds.amount(line.key), label: `valor do recebimento ${number}` } };
  if (line.state === 'PENDING') return line.dueOn ? { input: { paymentMethod: line.paymentMethod, amount, dueOn: line.dueOn } } : { issue: { fieldId: fieldIds.dueOn(line.key), label: `vencimento do recebimento ${number}` } };
  return line.receivedOn ? { input: { paymentMethod: line.paymentMethod, amount, receivedOn: line.receivedOn } } : { issue: { fieldId: fieldIds.receivedOn(line.key), label: `data de recebimento do recebimento ${number}` } };
}

/** D26: "Já recebida" incluída ou alterada (forma, valor ou data) em relação ao salvo, como o servidor conta. */
function receiptsAdded(saved: SaleDetail | null, installments: SaleInstallmentInput[]) {
  const pool = (saved?.installments ?? []).flatMap((part) => part.initialReceivedOn ? [`${part.paymentMethod}|${part.amount}|${part.initialReceivedOn}`] : []);
  let added = 0;
  for (const part of installments) {
    if (!part.receivedOn) continue;
    const at = pool.indexOf(`${part.paymentMethod}|${part.amount}|${part.receivedOn}`);
    if (at >= 0) pool.splice(at, 1); else added++;
  }
  return added;
}

/** Conversão única do formulário para a API (D15). Nunca devolve payload parcial: o PATCH substitui itens e parcelas. */
export function toDraftRequest(form: DraftForm, context: { saved: SaleDetail | null; canReceive: boolean }): DraftRequest {
  if (!context.saved) {
    const hasContent = form.items.length > 0 || form.payments.some((line) => line.touched) ||
      Boolean(form.attachmentIds?.length) || form.workOrderNumber.trim() !== '' || form.notes.trim() !== '';
    if (!form.customerId) return hasContent ? { kind: 'needs-customer' } : { kind: 'empty' };
    if (!form.items.length) return { kind: 'empty', dirty: hasContent };
  } else if (!form.customerId) return { kind: 'invalid', issue: { fieldId: fieldIds.customer, label: 'cliente' } };
  if (form.taxRuleInvalid) return { kind: 'invalid', issue: { fieldId: fieldIds.taxRule, label: 'regra de tributação' } };
  const items: SaleItemInput[] = [];
  for (const line of form.items) {
    const result = itemInput(line);
    if ('issue' in result) return { kind: 'invalid', issue: result.issue };
    items.push(result.input);
  }
  const installments: SaleInstallmentInput[] = [], paymentKeys: string[] = [];
  for (const [index, line] of form.payments.entries()) {
    const result = paymentInput(line, index);
    if (!result) continue;
    if ('issue' in result) return { kind: 'invalid', issue: result.issue };
    installments.push(result.input); paymentKeys.push(line.key);
  }
  if (!context.canReceive && receiptsAdded(context.saved, installments) > 0) return { kind: 'denied' };
  const input: SaleInput = { customerId: form.customerId, soldOn: form.soldOn || null, workOrderNumber: form.workOrderNumber.trim() || null, notes: form.notes.trim() || null,
    ...(form.fiscalSeriesId !== undefined ? { fiscalSeriesId: form.fiscalSeriesId } : {}), ...(form.attachmentIds ? { attachmentIds: form.attachmentIds } : {}), items, installments };
  return { kind: 'ready', input, itemKeys: form.items.map((line) => line.key), paymentKeys };
}

const optional = <T>(value: T | undefined) => value === undefined ? [] : [value];

/** Chave estável do que seria enviado: decide se há algo novo a salvar. */
export function draftKey(input: SaleInput) {
  return JSON.stringify([input.customerId, input.soldOn ?? null, input.workOrderNumber ?? null, input.notes ?? null, optional(input.fiscalSeriesId), input.attachmentIds ? [...input.attachmentIds].sort() : null,
    input.items.map((item) => [item.serviceId, optional(item.taxProfileId), item.quantity, item.unitPrice, item.discountAmount, optional(item.description), optional(item.performedOn),
      optional(item.inssRatePercent), optional(item.inssMaterialsAmount), optional(item.inssEquipmentAmount), optional(item.inssHospitalCleaning), optional(item.inssContractItemized)]),
    input.installments.map((part) => [part.paymentMethod, part.amount, part.dueOn ?? null, part.receivedOn ?? null])]);
}
/** Identidade de cada estado do pedido de salvamento (o efeito do hook só reage quando ela muda). */
export function requestKey(request: DraftRequest) {
  return request.kind === 'ready' ? draftKey(request.input) : request.kind === 'invalid' ? `invalid:${request.issue.fieldId}` : request.kind;
}

/** Retenção de INSS gravada x enviada, comparada em número ('3.5000' = '3.5'). Detalhe sem os campos (versão antiga) não é comparado. */
function sameInss(stored: SaleDetail['items'][number], item: Pick<SaleItemInput, 'inssRatePercent' | 'inssMaterialsAmount' | 'inssEquipmentAmount' | 'inssHospitalCleaning' | 'inssContractItemized'>) {
  if (stored.inssRatePercentOverride === undefined) return true;
  const rate = (value: string | null | undefined) => value == null ? null : Number(value);
  return rate(stored.inssRatePercentOverride) === rate(item.inssRatePercent) && (item.inssMaterialsAmount === undefined || Number(stored.inssMaterialsAmount) === Number(item.inssMaterialsAmount)) &&
    (item.inssEquipmentAmount === undefined || Number(stored.inssEquipmentAmount) === Number(item.inssEquipmentAmount)) &&
    (item.inssHospitalCleaning === undefined || stored.inssHospitalCleaning === item.inssHospitalCleaning) && (item.inssContractItemized === undefined || stored.inssContractItemized === item.inssContractItemized);
}

/**
 * A linha da tela é igual ao item gravado (quantidade, preço, desconto, regra e os cinco campos de INSS)? Só então a estimativa do servidor
 * ainda vale; com qualquer diferença, ou com erro de campo, ela está velha e a tela mostra "Calculado ao salvar" (Spec §7).
 */
export function lineMatchesSaved(line: ItemLine, saved: SaleDetail['items'][number]) {
  const same = (a: string, b: string) => Number(a.replace(',', '.')) === Number(b);
  if (!same(line.quantity, saved.quantity) || !same(line.unitPrice, saved.unitPrice) || !same(line.discountAmount || '0', saved.discountAmount)) return false;
  if (line.taxProfileId !== undefined && (saved.taxSnapshot?.profileId ?? null) !== line.taxProfileId) return false;
  const inss = inssFields(line);
  return !('issue' in inss) && sameInss(saved, inss);
}

/** Compara os campos persistidos que o pedido definiu. Entradas omitidas podem ter valores derivados. */
export function sameDraft(sale: SaleDetail, input: SaleInput): boolean {
  if (sale.customerId !== input.customerId || sale.soldOn !== input.soldOn ||
      sale.workOrderNumber !== (input.workOrderNumber ?? null) || sale.notes !== (input.notes ?? null) ||
      (input.fiscalSeriesId !== undefined && sale.fiscalSeriesId !== input.fiscalSeriesId)) return false;
  if (input.attachmentIds !== undefined && (sale.attachments === null ||
      JSON.stringify(sale.attachments.map(file => file.id).sort()) !== JSON.stringify([...input.attachmentIds].sort()))) return false;
  if (sale.items.length !== input.items.length || sale.installments.length !== input.installments.length) return false;
  return input.items.every((item, index) => {
    const stored = sale.items[index];
    return stored.serviceId === item.serviceId && stored.quantity === item.quantity &&
      stored.unitPrice === item.unitPrice && stored.discountAmount === item.discountAmount &&
      (item.taxProfileId === undefined || (stored.taxSnapshot?.profileId ?? null) === item.taxProfileId) &&
      (item.description === undefined || stored.descriptionSnapshot === (item.description?.trim() ?? null)) &&
      (item.performedOn === undefined || stored.performedOn === item.performedOn) && sameInss(stored, item);
  }) && input.installments.every((part, index) => {
    const stored = sale.installments[index];
    return stored.paymentMethod === part.paymentMethod && stored.amount === part.amount &&
      stored.dueOn === (part.dueOn ?? null) && stored.initialReceivedOn === (part.receivedOn ?? null);
  });
}

/** Campo do formulário para o `path` de uma pendência do servidor (422 SALE_NOT_READY). */
export function serverFieldId(path: string, keys: { itemKeys: string[]; paymentKeys: string[] }): string | null {
  const [root, index, field] = path.split('.');
  if (root === 'customerId') return fieldIds.customer;
  if (root === 'soldOn') return fieldIds.soldOn;
  if (root === 'items') {
    const key = index === undefined ? undefined : keys.itemKeys[Number(index)];
    if (!key) return fieldIds.service;
    if (field === 'inssRatePercent') return fieldIds.inssRate(key);
    if (field === 'inssMaterialsAmount') return fieldIds.inssMaterials(key);
    if (field === 'inssEquipmentAmount') return fieldIds.inssEquipment(key);
    return field === 'unitPrice' ? fieldIds.unitPrice(key) : field === 'discountAmount' ? fieldIds.discountAmount(key) : fieldIds.quantity(key);
  }
  if (root === 'installments') {
    const key = index === undefined ? undefined : keys.paymentKeys[Number(index)];
    return key ? fieldIds.amount(key) : fieldIds.addPayment;
  }
  return null;
}

/** P3: campos numéricos só positivos. Bloqueia sinal e notação científica na digitação; `unsigned` limpa a colagem. */
export function blockSignKeys(event: KeyboardEvent<HTMLInputElement>) {
  if (['-', '+', 'e', 'E'].includes(event.key)) event.preventDefault();
}
export const unsigned = (value: string) => value.replace(/[-+eE]/g, '');
