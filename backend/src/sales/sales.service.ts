import { BadRequestException, ConflictException, Inject, Injectable, Logger, NotFoundException, UnprocessableEntityException } from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { companies, customers, nfseDps, nfseEmissionRequests, nfsePreviews, receivableMovements, receivables, saleInstallments, saleItems, saleOrderCodes, saleReferenceHistory, sales, saleStatusHistory, services, storedFiles, users } from '@gestaonf/database/schema';
import { and, count, desc, eq, gte, ilike, inArray, isNotNull, lte, ne, or, sql, type SQL } from 'drizzle-orm';
import { isUniqueViolation } from '../common/validate.js';
import { lockProposalInTx, markProposalSaleConfirmedInTx, recordSaleDraftDiscardedInTx, revertProposalConversionInTx, type SaleCanceledCrmEffect, type SaleConfirmedCrmEffect } from '../crm/proposal-sale-link.js';
import { DatabaseService } from '../database/database.module.js';
import { FilesService, publicFile } from '../files/files.service.js';
import { FiscalService } from '../fiscal/fiscal.service.js';
import { saleFiscalState } from '../fiscal/sale-fiscal-state.js';
import { ANNEX_IV_ACTIVITY, checkWithholding, isCustomerAddressComplete } from '../fiscal/nfse-withholding.js';
import { can, requirePermission, type Actor } from '../permissions/actor.js';
import { requireMembershipPermission } from '../permissions/permission-resolver.js';
import { confirmationIssues, installmentsSumMismatchMessage } from './sale-confirmation-rules.js';
import { requireItemPrice, takeKeptItem, type PricedItem } from './sale-price-policy.js';
import { amount, cents, itemAmounts } from './sales-money.js';
import { ORDER_CODE_TAKEN, orderCode, paycodes } from './sales-codes.js';
import { createSaleSchema, initialReceiptSchema, type ConfirmSaleInput, type CreateSaleInput, type ListSalesInput, type ListSalesOverviewInput, type UpdateConfirmedSaleInput, type UpdateSaleInput } from './sales.schemas.js';

/** O percentual do item vai para `numeric(7,4)`: sempre com 4 casas, para a comparação de itens iguais não regravar sem necessidade. */
const inssRateColumn = (value: string) => { const [whole, fraction = ''] = value.split('.'); return `${whole}.${fraction.padEnd(4, '0')}`; };

export type SalesTx = Parameters<Parameters<DatabaseService['db']['transaction']>[0]>[0];
type FrozenSaleItem = Pick<typeof saleItems.$inferSelect, 'serviceId' | 'serviceNameSnapshot' | 'descriptionSnapshot' | 'unitLabelSnapshot' | 'nationalTaxCodeSnapshot' | 'nbsCodeSnapshot'>;
/** Origem do rascunho: o hash do pedido e, na conversão de proposta, a proposta e os itens congelados. */
export type DraftOptions = { requestHash: string; sourceProposalId?: string; frozenItems?: FrozenSaleItem[] };
export type SaleDetail = Awaited<ReturnType<SalesService['getInTx']>>;
export type SaleDraftDiscardedLog = {
  event: 'sale_draft_discarded';
  companyId: string;
  saleId: string;
  orderCode: string;
  userId: string;
  sourceProposalId: string | null;
};

/** A conversão de proposta preserva preços já autorizados na proposta. */
type SaleWritePolicy = { actor: Actor; entry: string; trustedPrices?: boolean; keptItems?: PricedItem[] };

export function constraintName(error: unknown): string | null {
  if (!error || typeof error !== 'object') return null;
  if ('constraint_name' in error && typeof error.constraint_name === 'string') return error.constraint_name;
  if ('constraint' in error && typeof error.constraint === 'string') return error.constraint;
  return 'cause' in error ? constraintName(error.cause) : null;
}

const idempotencyKeyReused = () => new ConflictException({
  statusCode: 409, code: 'IDEMPOTENCY_KEY_REUSED', message: 'Chave de criação já usada com dados diferentes',
});

/**
 * Trava da venda (D14): fora do "Editar venda" (updateConfirmed), só o rascunho é alterável.
 * Versão divergente é outro erro (VERSION_CONFLICT), para a interface oferecer recarregar.
 */
function assertDraft(sale: { status: string; version: number }, expectedVersion: number) {
  if (sale.status !== 'DRAFT') {
    throw new ConflictException({ statusCode: 409, code: 'SALE_LOCKED', message: sale.status === 'CONFIRMED' ? 'Esta venda está confirmada. Para alterar, use "Editar venda".' : 'Venda excluída não pode ser alterada.' });
  }
  if (sale.version !== expectedVersion) throw new ConflictException({ statusCode: 409, code: 'VERSION_CONFLICT', message: 'Pedido alterado. Atualize antes de salvar.' });
}

/** Baixa registrada junto com a venda exige `finance.receive` (D6), em qualquer canal. */
function requireInitialReceipts(actor: Actor, count: number, entry: string) {
  if (count > 0) requirePermission(actor, 'finance.receive', entry);
}
const receivedCount = (parts: readonly object[]) => parts.filter(part => 'receivedOn' in part).length;

function savedInitialReceipts(parts: Array<typeof saleInstallments.$inferSelect>): ConfirmSaleInput['initialReceipts'] {
  return parts.flatMap((part) => part.initialReceivedOn ? [{
    installmentId: part.id, amount: part.amount,
    paymentMethod: initialReceiptSchema.shape.paymentMethod.parse(part.paymentMethod), receivedOn: part.initialReceivedOn,
  }] : []);
}

/** Conta inclusões e alterações em parcelas já recebidas. Cada parcela gravada cobre uma entrada, mesmo com valores iguais. */
function newReceiptCount(
  stored: ReadonlyArray<{ paymentMethod: string; amount: string; initialReceivedOn: string | null }>,
  next: CreateSaleInput['installments'],
) {
  const pool = stored.flatMap(part => part.initialReceivedOn ? [`${part.paymentMethod}|${part.amount}|${part.initialReceivedOn}`] : []);
  let added = 0;
  for (const part of next) {
    if (!('receivedOn' in part)) continue;
    const index = pool.indexOf(`${part.paymentMethod}|${part.amount}|${part.receivedOn}`);
    if (index >= 0) pool.splice(index, 1);
    else added++;
  }
  return added;
}

/** Quem não vê anexos não os altera: enviar a lista (que substitui a atual) exige `sales.attachments_view` (D18). */
function requireAttachmentChange(actor: Actor, attachmentIds: readonly string[] | undefined, entry: string) {
  if (attachmentIds !== undefined) requirePermission(actor, 'sales.attachments_view', entry);
}

/** Sem `sales.attachments_view`, o detalhe não revela anexos (D18): `null` significa "não visível". */
export function presentSale<T extends { attachments: unknown }>(actor: Actor, sale: T): Omit<T, 'attachments'> & { attachments: T['attachments'] | null } {
  return { ...sale, attachments: can(actor, 'sales.attachments_view') ? sale.attachments : null };
}

@Injectable()
export class SalesService {
  private readonly logger = new Logger(SalesService.name);

  constructor(@Inject(DatabaseService) private readonly database: DatabaseService, @Inject(FilesService) private readonly files: FilesService,
    @Inject(FiscalService) private readonly fiscal: FiscalService) {}

  private async prepare(input: CreateSaleInput | UpdateConfirmedSaleInput, policy: SaleWritePolicy, existing?: { customerId: string; serviceIds: Set<string>; itemSnapshots?: Map<string, typeof saleItems.$inferSelect> }, db: DatabaseService['db'] | SalesTx = this.database.db) {
    const companyId = policy.actor.companyId;
    const keptPool = [...(policy.keptItems ?? [])];
    const [customer] = await db.select().from(customers)
      .where(and(eq(customers.companyId, companyId), eq(customers.id, input.customerId))).limit(1);
    if (!customer || (customer.status !== 'ACTIVE' && customer.id !== existing?.customerId)) throw new BadRequestException('Selecione um cliente ativo desta empresa');
    const [company] = await db.select({ city: companies.cityIbgeCode }).from(companies).where(eq(companies.id, companyId)).limit(1);
    const itemRows = [];
    for (const [index, item] of input.items.entries()) {
      const [service] = await db.select().from(services)
        .where(and(eq(services.companyId, companyId), eq(services.id, item.serviceId))).limit(1);
      if (!service || (service.status !== 'ACTIVE' && !existing?.serviceIds.has(service.id))) throw new BadRequestException('Selecione apenas serviços ativos desta empresa');
      const calculated = itemAmounts(item.quantity, item.unitPrice, item.discountAmount);
      const original = 'id' in item && typeof item.id === 'string' ? existing?.itemSnapshots?.get(item.id) : undefined;
      if (original && original.serviceId !== item.serviceId) throw new BadRequestException('Serviço original do item não corresponde ao cadastro');
      if (!policy.trustedPrices) requireItemPrice(policy.actor, item, original ?? takeKeptItem(keptPool, item), service.suggestedUnitPrice, policy.entry);
      // RN13: só os campos de INSS enviados diferentes do padrão contam (desvio 3); o resto é preservado (RN14).
      const sentInss = (item.inssRatePercent ?? null) !== null || (item.inssMaterialsAmount ?? '0.00') !== '0.00'
        || (item.inssEquipmentAmount ?? '0.00') !== '0.00' || item.inssHospitalCleaning === true || item.inssContractItemized === true;
      if (sentInss && service.simplesActivityCode !== ANNEX_IV_ACTIVITY) throw new BadRequestException('A retenção de INSS só se aplica a serviços do Anexo IV (categoria 14).');
      const inssFields = {
        inssRatePercentOverride: item.inssRatePercent === undefined ? original?.inssRatePercentOverride ?? null : item.inssRatePercent === null ? null : inssRateColumn(item.inssRatePercent),
        inssMaterialsAmount: item.inssMaterialsAmount ?? original?.inssMaterialsAmount ?? '0.00',
        inssEquipmentAmount: item.inssEquipmentAmount ?? original?.inssEquipmentAmount ?? '0.00',
        inssHospitalCleaning: item.inssHospitalCleaning ?? original?.inssHospitalCleaning ?? false,
        inssContractItemized: item.inssContractItemized ?? original?.inssContractItemized ?? false,
      };
      // A segunda barreira é o CHECK do banco; a primeira é esta, para a edição nunca virar erro 500 (inclusive quando o total do item muda).
      if (cents(inssFields.inssMaterialsAmount) + cents(inssFields.inssEquipmentAmount) > cents(calculated.totalAmount))
        throw new BadRequestException('Materiais e equipamentos não podem passar do valor do serviço.');
      const tax = original && item.taxProfileId === undefined ? null : await this.fiscal.resolveTax(companyId, service.id,
        input.soldOn ?? new Date().toISOString().slice(0, 10), company?.city ?? null, db, item.taxProfileId);
      itemRows.push({
        companyId, serviceId: service.id, position: index + 1,
        serviceNameSnapshot: original?.serviceNameSnapshot ?? service.name,
        descriptionSnapshot: item.description === undefined ? original?.descriptionSnapshot ?? service.description : item.description,
        unitLabelSnapshot: original?.unitLabelSnapshot ?? service.unitLabel,
        nationalTaxCodeSnapshot: original ? original.nationalTaxCodeSnapshot : service.nationalTaxCode,
        nbsCodeSnapshot: original ? original.nbsCodeSnapshot : service.nbsCode,
        // D2: a classificação IBS/CBS é sempre renovada a partir do serviço (diferente de cTribNac/NBS, congelados acima).
        operationIndicatorCodeSnapshot: service.operationIndicatorCode,
        ibsCbsClassCodeSnapshot: service.ibsCbsClassCode,
        taxProfileRevisionId: original && item.taxProfileId === undefined ? original.taxProfileRevisionId : tax?.revisionId ?? null,
        taxSnapshot: original && item.taxProfileId === undefined ? original.taxSnapshot : tax?.snapshot ?? null,
        // Reserva legada (Spec Anexo IV D9): só o preenchimento de transição grava; o app só a copia junto do controle congelado.
        legacySimplesTotalTaxPercent: original && item.taxProfileId === undefined ? original.legacySimplesTotalTaxPercent : null,
        quantity: item.quantity, unitPrice: item.unitPrice, grossAmount: calculated.grossAmount,
        discountAmount: item.discountAmount, totalAmount: calculated.totalAmount,
        performedOn: item.performedOn === undefined ? original?.performedOn ?? null : item.performedOn,
        ...inssFields,
      });
    }
    const subtotal = itemRows.reduce((sum, row) => sum + cents(row.grossAmount), 0n);
    const discount = itemRows.reduce((sum, row) => sum + cents(row.discountAmount), 0n);
    return {
      customer,
      // D11: a venda não se vincula a série; a emissão escolhe a série do ambiente. Coluna removida em migração futura.
      fiscalSeriesId: null,
      itemRows,
      totals: { subtotalAmount: amount(subtotal), discountAmount: amount(discount), totalAmount: amount(subtotal - discount) },
      installmentRows: input.installments.map((part, index) => ({
        companyId, number: index + 1, paymentMethod: part.paymentMethod, amount: part.amount,
        dueOn: 'dueOn' in part ? part.dueOn : null,
        initialReceivedOn: 'receivedOn' in part ? part.receivedOn : null,
      })),
    };
  }

  async create(actor: Actor, key: string, input: CreateSaleInput, entry: string) {
    const { companyId, userId } = actor;
    const hash = createHash('sha256').update(JSON.stringify({ userId, input })).digest('hex');
    const previous = await this.database.db.select({ id: sales.id, requestHash: sales.requestHash }).from(sales)
      .where(and(eq(sales.companyId, companyId), eq(sales.idempotencyKey, key))).limit(1);
    if (previous[0]) {
      if (previous[0].requestHash !== hash) throw idempotencyKeyReused();
      return this.get(companyId, previous[0].id);
    }
    for (let attempt = 0; attempt < 128; attempt++) {
      try {
        return await this.database.db.transaction(async (tx) => {
          const sale = await this.createDraftInTx(tx, actor, key, input, { requestHash: hash }, entry);
          return this.readDetail(tx, companyId, sale.id);
        });
      } catch (error) {
        if (!isUniqueViolation(error)) throw error;
        const [existing] = await this.database.db.select({ id: sales.id, requestHash: sales.requestHash }).from(sales)
          .where(and(eq(sales.companyId, companyId), eq(sales.idempotencyKey, key))).limit(1);
        if (existing) {
          if (existing.requestHash !== hash) throw idempotencyKeyReused();
          return this.get(companyId, existing.id);
        }
        if (constraintName(error) !== ORDER_CODE_TAKEN) throw new ConflictException('Conflito ao registrar pedido');
      }
    }
    throw new ConflictException('Não foi possível reservar um código de pedido; tente novamente');
  }

  /** Internal only: composes a draft sale with another domain command atomically. */
  async createDraftInTx(tx: SalesTx, actor: Actor, key: string, input: CreateSaleInput,
    options: DraftOptions, entry: string) {
    const { companyId, userId } = actor;
    requireInitialReceipts(actor, receivedCount(input.installments), entry);
    requireAttachmentChange(actor, input.attachmentIds, entry);
    const prepared = await this.prepare(input, { actor, entry, trustedPrices: Boolean(options.sourceProposalId) }, undefined, tx);
    if (options.frozenItems) for (const [i, snapshot] of options.frozenItems.entries()) {
      if (!prepared.itemRows[i] || prepared.itemRows[i].serviceId !== snapshot.serviceId) throw new BadRequestException('Snapshot de proposta não corresponde ao serviço');
      Object.assign(prepared.itemRows[i], snapshot);
    }
    const saleId = randomUUID();
    const code = orderCode();
    // A colisão no registro permanente permite ao chamador repetir o sorteio.
    await tx.insert(saleOrderCodes).values({ companyId, orderCode: code, saleId, sourceProposalId: options.sourceProposalId ?? null });
    const [sale] = await tx.insert(sales).values({ id: saleId, companyId, orderCode: code, customerId: prepared.customer.id,
      customerKindSnapshot: prepared.customer.kind, customerNameSnapshot: prepared.customer.name, customerTaxIdSnapshot: prepared.customer.taxId,
      workOrderNumber: input.workOrderNumber ?? null, soldOn: input.soldOn ?? null, notes: input.notes ?? null,
      fiscalSeriesId: prepared.fiscalSeriesId, ...prepared.totals,
      createdByUserId: userId, idempotencyKey: key, requestHash: options.requestHash, sourceProposalId: options.sourceProposalId ?? null }).returning();
    if (prepared.itemRows.length) await tx.insert(saleItems).values(prepared.itemRows.map(row => ({ ...row, saleId: sale.id })));
    if (prepared.installmentRows.length) await tx.insert(saleInstallments).values(prepared.installmentRows.map(row => ({ ...row, saleId: sale.id })));
    await this.files.syncSaleInTx(tx, { companyId, userId }, sale.id, input.attachmentIds);
    await tx.insert(saleStatusHistory).values({ companyId, saleId: sale.id, fromStatus: null, toStatus: 'DRAFT', actorUserId: userId });
    return sale;
  }

  /** Cria o rascunho na transação recebida. O savepoint permite repetir uma colisão de número. Sem `requestHash`, usa o hash do usuário e da entrada. */
  async createDraftRetryingInTx(tx: SalesTx, actor: Actor, key: string, rawInput: CreateSaleInput, entry: string, options: Partial<DraftOptions> = {}) {
    const input = createSaleSchema.parse(rawInput);
    const requestHash = options.requestHash ?? createHash('sha256').update(JSON.stringify({ userId: actor.userId, input })).digest('hex');
    for (let attempt = 0; attempt < 16; attempt++) {
      try {
        return await tx.transaction((savepoint) => this.createDraftInTx(savepoint, actor, key, input, { ...options, requestHash }, entry));
      } catch (error) {
        if (!isUniqueViolation(error) || constraintName(error) !== ORDER_CODE_TAKEN) throw error;
      }
    }
    throw new ConflictException('Não foi possível reservar um código de pedido; tente novamente');
  }

  /** Confirma o rascunho com os recebimentos iniciais marcados nas parcelas gravadas. */
  async confirmDraftInTx(tx: SalesTx, actor: Actor, id: string, expectedVersion: number, entry: string) {
    const parts = await tx.select().from(saleInstallments)
      .where(and(eq(saleInstallments.companyId, actor.companyId), eq(saleInstallments.saleId, id))).orderBy(saleInstallments.number);
    return this.confirmInTx(tx, actor, id, { expectedVersion, initialReceipts: savedInitialReceipts(parts) }, entry);
  }

  /** Cria e confirma na mesma transação, devolvendo as linhas gravadas. */
  async createConfirmedInTx(tx: SalesTx, actor: Actor, key: string, rawInput: CreateSaleInput, entry: string) {
    const { companyId } = actor;
    const sale = await this.createDraftRetryingInTx(tx, actor, key, rawInput, entry);
    await this.confirmDraftInTx(tx, actor, sale.id, sale.version, entry);
    const [confirmed] = await tx.select().from(sales).where(eq(sales.id, sale.id)).limit(1);
    // Lidas de novo depois da confirmação: só então as parcelas têm o paycode gravado.
    const installments = await tx.select().from(saleInstallments).where(and(eq(saleInstallments.companyId, companyId), eq(saleInstallments.saleId, sale.id))).orderBy(saleInstallments.number);
    const items = await tx.select().from(saleItems).where(and(eq(saleItems.companyId, companyId), eq(saleItems.saleId, sale.id))).orderBy(saleItems.position);
    return { sale: confirmed, items, installments };
  }

  /** Regra única de filtro da listagem de pedidos (por empresa e consolidada). */
  private listConditions(companyIds: string[], input: { status: ListSalesInput['status']; search?: string; customerId?: string; from?: string; to?: string }, options?: { createdByUserId?: string }) {
    const conditions: SQL[] = [companyIds.length === 1 ? eq(sales.companyId, companyIds[0]) : inArray(sales.companyId, companyIds)];
    if (options?.createdByUserId) conditions.push(eq(sales.createdByUserId, options.createdByUserId));
    // "Todos" não traz vendas excluídas (CANCELED); elas só aparecem no filtro próprio.
    conditions.push(input.status === 'ALL' ? ne(sales.status, 'CANCELED') : eq(sales.status, input.status));
    if (input.customerId) conditions.push(eq(sales.customerId, input.customerId));
    if (input.from) conditions.push(gte(sales.soldOn, input.from));
    if (input.to) conditions.push(lte(sales.soldOn, input.to));
    if (input.search) {
      const escaped = input.search.replace(/[\\%_]/g, '\\$&');
      conditions.push(or(eq(sales.orderCode, input.search), ilike(sales.workOrderNumber, `%${escaped}%`), ilike(sales.customerNameSnapshot, `%${escaped}%`))!);
    }
    return and(...conditions)!;
  }

  private async listItems(where: SQL, limit: number, offset: number) {
    const rows = await this.database.db.select({ sale: sales, createdByUserName: users.name }).from(sales)
      .innerJoin(users, eq(sales.createdByUserId, users.id))
      .where(where).orderBy(desc(sales.createdAt), desc(sales.id)).limit(limit).offset(offset);
    return rows.map(({ sale, createdByUserName }) => {
      const { idempotencyKey: _key, requestHash: _hash, ...publicSale } = sale;
      return { ...publicSale, createdByUserName };
    });
  }

  /** `options` é de uso interno (assistente); não faz parte da API HTTP. */
  async list(companyId: string, input: ListSalesInput, options?: { createdByUserId?: string }) {
    const where = this.listConditions([companyId], input, options);
    const [items, [total]] = await Promise.all([this.listItems(where, input.limit, input.offset), this.database.db.select({ count: count() }).from(sales).where(where)]);
    return { items, total: total.count, limit: input.limit, offset: input.offset };
  }

  async overview(companyIds: string[], input: ListSalesOverviewInput) {
    const where = this.listConditions(companyIds, input);
    // Soma em numeric (exata): todas as parcelas têm escala 2; o texto volta como "1234.56", igual aos demais valores da API.
    const [items, [aggregate]] = await Promise.all([
      this.listItems(where, input.limit, input.offset),
      this.database.db.select({
        total: sql<number>`count(*)::int`,
        amount: sql<string>`coalesce(sum(${sales.totalAmount}), 0)::numeric(17,2)::text`,
      }).from(sales).where(where),
    ]);
    return { items, total: aggregate.total, limit: input.limit, offset: input.offset, summary: { amount: aggregate.amount, excludesCanceled: input.status !== 'CANCELED' }, companyIds };
  }

  async get(companyId: string, id: string) {
    // Cabeçalho e linhas precisam refletir a mesma versão durante a reconciliação do rascunho.
    return this.database.db.transaction(tx => this.readDetail(tx, companyId, id), {
      isolationLevel: 'repeatable read', accessMode: 'read only',
    });
  }

  /** Lê o detalhe na transação do chamador. */
  getInTx(tx: SalesTx, companyId: string, id: string) {
    return this.readDetail(tx, companyId, id);
  }

  private async missingSale(tx: SalesTx, companyId: string, id: string) {
    const [discarded] = await tx.select({ saleId: saleOrderCodes.saleId }).from(saleOrderCodes)
      .where(and(eq(saleOrderCodes.companyId, companyId), eq(saleOrderCodes.saleId, id), isNotNull(saleOrderCodes.discardedAt))).limit(1);
    return discarded
      ? new NotFoundException({ statusCode: 404, code: 'SALE_DRAFT_DISCARDED', message: 'Este rascunho foi descartado.' })
      : new NotFoundException('Pedido não encontrado');
  }

  /**
   * Estimativa de retenções por item (Spec Anexo IV §7), pelo mesmo módulo da prévia. Só consulta o que precisa quando algum item
   * tem retenção; com achado da prévia (cliente, categoria, piso, MEI) a estimativa é nula e a prévia explica o motivo.
   */
  private async withholdingEstimates(tx: SalesTx, companyId: string, customerId: string, items: Array<typeof saleItems.$inferSelect>) {
    const estimates = new Map<string, NonNullable<ReturnType<typeof checkWithholding>['estimate']>>();
    const hasWithholding = items.some((item) => item.taxSnapshot?.issWithholdingSuggestion || Number(item.taxSnapshot?.inssRatePercent ?? 0) > 0 || item.inssRatePercentOverride !== null);
    if (!hasWithholding) return estimates;
    const [[company], [customer], serviceRows] = await Promise.all([
      tx.select({ option: companies.simplesNationalOption }).from(companies).where(eq(companies.id, companyId)).limit(1),
      tx.select().from(customers).where(and(eq(customers.companyId, companyId), eq(customers.id, customerId))).limit(1),
      tx.select({ id: services.id, simplesActivityCode: services.simplesActivityCode, nationalTaxCode: services.nationalTaxCode }).from(services)
        .where(and(eq(services.companyId, companyId), inArray(services.id, items.map((item) => item.serviceId)))),
    ]);
    if (!company || !customer) return estimates;
    for (const item of items) {
      const service = serviceRows.find((row) => row.id === item.serviceId);
      const result = checkWithholding({
        serviceName: item.serviceNameSnapshot, simplesOption: company.option, simplesActivityCode: service?.simplesActivityCode ?? null,
        nationalTaxCode: item.nationalTaxCodeSnapshot ?? service?.nationalTaxCode ?? null, grossAmount: item.grossAmount, discountAmount: item.discountAmount,
        tax: item.taxSnapshot, sale: item,
        customer: { kind: customer.kind, taxId: customer.taxId, addressComplete: isCustomerAddressComplete(customer) },
      });
      if (!result.findings.length && result.estimate) estimates.set(item.id, result.estimate);
    }
    return estimates;
  }

  private async readDetail(tx: SalesTx, companyId: string, id: string) {
    const [sale] = await tx.select().from(sales).where(and(eq(sales.companyId, companyId), eq(sales.id, id))).limit(1);
    if (!sale) throw await this.missingSale(tx, companyId, id);
    const [items, installments, openReceivables, [company], attachments] = await Promise.all([
      tx.select().from(saleItems).where(and(eq(saleItems.companyId, companyId), eq(saleItems.saleId, id))).orderBy(saleItems.position),
      tx.select().from(saleInstallments).where(and(eq(saleInstallments.companyId, companyId), eq(saleInstallments.saleId, id))).orderBy(saleInstallments.number),
      tx.select().from(receivables).where(and(eq(receivables.companyId, companyId), eq(receivables.saleId, id))),
      tx.select({ timezone: companies.timezone }).from(companies).where(eq(companies.id, companyId)).limit(1),
      tx.select().from(storedFiles).where(and(eq(storedFiles.companyId, companyId), eq(storedFiles.saleId, id), eq(storedFiles.status, 'READY'))).orderBy(storedFiles.createdAt, storedFiles.id),
    ]);
    const movements = openReceivables.length ? await tx.select().from(receivableMovements)
      .where(and(eq(receivableMovements.companyId, companyId), inArray(receivableMovements.receivableId, openReceivables.map((entry) => entry.id))))
      .orderBy(receivableMovements.recordedAt) : [];
    const today = new Intl.DateTimeFormat('sv-SE', { timeZone: company?.timezone ?? 'America/Sao_Paulo', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
    const { idempotencyKey: _key, requestHash: _hash, ...publicSale } = sale;
    const withholdingEstimates = await this.withholdingEstimates(tx, companyId, sale.customerId, items);
    return {
      ...publicSale, items: items.map((item) => ({ ...item, withholdingEstimate: withholdingEstimates.get(item.id) ?? null })), attachments: attachments.map(publicFile),
      installments: installments.map((part) => {
        const receivable = openReceivables.find((entry) => entry.saleInstallmentId === part.id);
        const partMovements = receivable ? movements.filter((entry) => entry.receivableId === receivable.id) : [];
        const paid = partMovements.reduce((sum, entry) => sum + (entry.kind === 'RECEIPT' ? cents(entry.amount) : -cents(entry.amount)), 0n);
        const remaining = cents(part.amount) - paid;
        return {
          ...part, receivableId: receivable?.id ?? null, paidAmount: amount(paid), remainingAmount: amount(remaining),
          paymentStatus: !receivable ? 'DRAFT' : remaining === 0n ? 'PAID' : part.dueOn && part.dueOn < today ? 'OVERDUE' : 'PENDING',
          movements: partMovements,
        };
      }),
    };
  }

  async update(actor: Actor, id: string, input: UpdateSaleInput, entry: string) {
    return this.database.db.transaction((tx) => this.updateDraftInTx(tx, actor, id, input, entry));
  }

  async updateDraftInTx(tx: SalesTx, actor: Actor, id: string, input: UpdateSaleInput, entry: string): Promise<SaleDetail> {
    const { companyId, userId } = actor;
    requirePermission(actor, 'sales.create', entry);
    requireAttachmentChange(actor, input.attachmentIds, entry);
    const [sale] = await tx.select().from(sales).where(and(eq(sales.companyId, companyId), eq(sales.id, id))).for('update').limit(1);
    if (!sale) throw new NotFoundException('Pedido não encontrado');
    assertDraft(sale, input.expectedVersion);
    // Com a venda travada, parcelas e preços de referência correspondem à versão conferida.
    const stored = await tx.select({
      paymentMethod: saleInstallments.paymentMethod, amount: saleInstallments.amount, initialReceivedOn: saleInstallments.initialReceivedOn,
    }).from(saleInstallments).where(and(eq(saleInstallments.companyId, companyId), eq(saleInstallments.saleId, id)));
    requireInitialReceipts(actor, newReceiptCount(stored, input.installments), entry);
    const keptItems = await tx.select({
      serviceId: saleItems.serviceId, quantity: saleItems.quantity, unitPrice: saleItems.unitPrice, discountAmount: saleItems.discountAmount,
    }).from(saleItems).where(and(eq(saleItems.companyId, companyId), eq(saleItems.saleId, id)));
    const prepared = await this.prepare(input, { actor, entry, keptItems }, {
      customerId: sale.customerId, serviceIds: new Set(keptItems.map(item => item.serviceId)),
    }, tx);
    await tx.delete(saleItems).where(and(eq(saleItems.companyId, companyId), eq(saleItems.saleId, id)));
    await tx.delete(saleInstallments).where(and(eq(saleInstallments.companyId, companyId), eq(saleInstallments.saleId, id)));
    if (prepared.itemRows.length) await tx.insert(saleItems).values(prepared.itemRows.map((row) => ({ ...row, saleId: id })));
    if (prepared.installmentRows.length) await tx.insert(saleInstallments).values(prepared.installmentRows.map((row) => ({ ...row, saleId: id })));
    await this.files.syncSaleInTx(tx, { companyId, userId }, id, input.attachmentIds);
    await tx.update(sales).set({
      customerId: prepared.customer.id, customerKindSnapshot: prepared.customer.kind, customerNameSnapshot: prepared.customer.name,
      customerTaxIdSnapshot: prepared.customer.taxId, workOrderNumber: input.workOrderNumber ?? null,
      soldOn: input.soldOn ?? null, notes: input.notes ?? null, fiscalSeriesId: prepared.fiscalSeriesId,
      ...prepared.totals, version: sale.version + 1, updatedAt: new Date(),
    }).where(and(eq(sales.companyId, companyId), eq(sales.id, id)));
    // Captura a versão gravada enquanto o lock ainda impede outra edição.
    return this.getInTx(tx, companyId, id);
  }

  async updateConfirmed(actor: Actor, id: string, input: UpdateConfirmedSaleInput, entry: string) {
    await this.database.db.transaction((tx) => this.updateConfirmedInTx(tx, actor, id, input, entry));
    return this.get(actor.companyId, id);
  }

  /** Trava a venda antes de ler e validar os dados usados na edição. */
  async updateConfirmedInTx(tx: SalesTx, actor: Actor, id: string, input: UpdateConfirmedSaleInput, entry: string,
    { preserveCustomerSnapshot = false }: { preserveCustomerSnapshot?: boolean } = {}): Promise<SaleDetail> {
    requirePermission(actor, 'sales.edit', entry);
    requireAttachmentChange(actor, input.attachmentIds, entry);
    const { companyId, userId } = actor;
    const [sale] = await tx.select().from(sales).where(and(eq(sales.companyId, companyId), eq(sales.id, id))).for('update').limit(1);
    if (!sale) throw await this.missingSale(tx, companyId, id);
    if (sale.status !== 'CONFIRMED') throw new ConflictException('Somente vendas confirmadas podem ser editadas aqui');
    if (sale.version !== input.expectedVersion) throw new ConflictException('Esta venda foi alterada. Reabra o pedido antes de salvar.');
    const current = await this.getInTx(tx, companyId, id);
    const newReceipts = input.installments.filter(part => 'receivedOn' in part &&
      (!part.id || !current.installments.find(existing => existing.id === part.id)?.initialReceivedOn)).length;
    requireInitialReceipts(actor, newReceipts, entry);
    const itemIds = input.items.flatMap((item) => item.id ? [item.id] : []);
    if (new Set(itemIds).size !== itemIds.length || itemIds.some((itemId) => !current.items.some((item) => item.id === itemId))) {
      throw new BadRequestException('Item original inválido nesta venda');
    }
    const prepared = await this.prepare(input, { actor, entry }, {
      customerId: current.customerId,
      serviceIds: new Set(current.items.map((item) => item.serviceId)),
      itemSnapshots: new Map(current.items.map((item) => [item.id, item])),
    }, tx);
    const total = cents(prepared.totals.totalAmount);
    const distributed = prepared.installmentRows.reduce((sum, part) => sum + cents(part.amount), 0n);
    if (total <= 0n) throw new BadRequestException('O total do pedido deve ser maior que zero.');
    if (distributed !== total) throw new BadRequestException(installmentsSumMismatchMessage(distributed, total));
    const ids = input.installments.flatMap((part) => part.id ? [part.id] : []);
    if (new Set(ids).size !== ids.length) throw new BadRequestException('Recebimento duplicado na edição');
    const fiscalState = await saleFiscalState(tx, companyId, id);
    if (!fiscalState.canEditSale) throw new ConflictException(fiscalState.lockReason);
    const existing = await tx.select().from(saleInstallments)
      .where(and(eq(saleInstallments.companyId, companyId), eq(saleInstallments.saleId, id))).orderBy(saleInstallments.number);
    if (ids.some((partId) => !existing.some((part) => part.id === partId))) throw new BadRequestException('Recebimento não pertence a esta venda');
    const open = await tx.select().from(receivables)
      .where(and(eq(receivables.companyId, companyId), eq(receivables.saleId, id))).for('update');
    if (open.length !== existing.length) throw new ConflictException('Os recebimentos desta venda estão inconsistentes');
    const movements = open.length ? await tx.select().from(receivableMovements)
      .where(and(eq(receivableMovements.companyId, companyId), inArray(receivableMovements.receivableId, open.map((row) => row.id)))) : [];
    const historyByPart = new Map(existing.map((part) => {
      const receivable = open.find((row) => row.saleInstallmentId === part.id);
      const history = movements.filter((movement) => movement.receivableId === receivable?.id);
      const paid = history.reduce((sum, movement) => sum + (movement.kind === 'RECEIPT' ? cents(movement.amount) : -cents(movement.amount)), 0n);
      return [part.id, { receivable, history, paid }] as const;
    }));

    for (const part of existing) {
      const nextIndex = input.installments.findIndex((entry) => entry.id === part.id);
      const next = input.installments[nextIndex];
      const state = historyByPart.get(part.id)!;
      if (!next) {
        if (state.history.length) throw new ConflictException(`O pagamento ${part.paycode} tem histórico de baixas e não pode ser removido`);
        await tx.delete(receivables).where(eq(receivables.id, state.receivable!.id));
        await tx.delete(saleInstallments).where(eq(saleInstallments.id, part.id));
        continue;
      }
      if (cents(next.amount) < state.paid) throw new ConflictException(`O pagamento ${part.paycode} não pode ficar abaixo do valor já baixado`);
      const receivedOn = 'receivedOn' in next ? next.receivedOn ?? null : null;
      if (state.history.length && (part.initialReceivedOn !== receivedOn ||
        (part.initialReceivedOn && (next.amount !== part.amount || next.paymentMethod !== part.paymentMethod)))) {
        throw new ConflictException(`O pagamento ${part.paycode} já tem baixas; data, forma e valor do recebimento inicial devem ser preservados`);
      }
      if (part.number !== nextIndex + 1) {
        await tx.update(saleInstallments).set({ number: part.number + 1000 }).where(eq(saleInstallments.id, part.id));
      }
    }

    const reservedCodes = new Set(existing.map((part) => part.paycode).filter((code): code is string => !!code));
    for (const [index, part] of input.installments.entries()) {
      const dueOn = 'dueOn' in part ? part.dueOn ?? null : null;
      const initialReceivedOn = 'receivedOn' in part ? part.receivedOn ?? null : null;
      if (part.id) {
        const old = existing.find((entry) => entry.id === part.id)!;
        const state = historyByPart.get(old.id)!;
        const receivable = state.receivable!;
        const registerInitial = initialReceivedOn !== null && !state.history.length;
        if (old.number !== index + 1 || old.paymentMethod !== part.paymentMethod || old.amount !== part.amount ||
          old.dueOn !== dueOn || old.initialReceivedOn !== initialReceivedOn || registerInitial) {
          await tx.update(saleInstallments).set({
            number: index + 1, paymentMethod: part.paymentMethod, amount: part.amount, dueOn, initialReceivedOn, updatedAt: new Date(),
          }).where(eq(saleInstallments.id, old.id));
        }
        if (receivable.originalAmount !== part.amount || receivable.dueOn !== dueOn || registerInitial) {
          await tx.update(receivables).set({ originalAmount: part.amount, dueOn, updatedAt: new Date() })
            .where(eq(receivables.id, receivable.id));
        }
        if (registerInitial) {
          await tx.insert(receivableMovements).values({ companyId, receivableId: receivable.id, kind: 'RECEIPT',
            amount: part.amount, paymentMethod: part.paymentMethod, effectiveOn: initialReceivedOn, createdByUserId: userId });
        }
      } else {
        let code = paycodes(1)[0];
        while (reservedCodes.has(code)) code = paycodes(1)[0];
        reservedCodes.add(code);
        const [inserted] = await tx.insert(saleInstallments).values({ companyId, saleId: id, number: index + 1,
          paycode: code, paymentMethod: part.paymentMethod, amount: part.amount, dueOn, initialReceivedOn })
          .returning({ id: saleInstallments.id });
        const [receivable] = await tx.insert(receivables).values({ companyId, saleId: id, saleInstallmentId: inserted.id,
          originalAmount: part.amount, dueOn }).returning({ id: receivables.id });
        if (initialReceivedOn) await tx.insert(receivableMovements).values({ companyId, receivableId: receivable.id,
          kind: 'RECEIPT', amount: part.amount, paymentMethod: part.paymentMethod,
          effectiveOn: initialReceivedOn, createdByUserId: userId });
      }
    }

    const keepItems = current.items.length === prepared.itemRows.length && prepared.itemRows.every((row, index) => {
      // `withholdingEstimate` é derivado do detalhe (readDetail), não é coluna: fora da comparação com a linha preparada.
      const { id: currentId, saleId: _saleId, createdAt: _createdAt, updatedAt: _updatedAt, withholdingEstimate: _estimate, ...saved } = current.items[index];
      return input.items[index].id === currentId && isDeepStrictEqual(row, saved);
    });
    if (!keepItems) {
      await tx.delete(saleItems).where(and(eq(saleItems.companyId, companyId), eq(saleItems.saleId, id)));
      await tx.insert(saleItems).values(prepared.itemRows.map((row) => ({ ...row, saleId: id })));
    }
    await this.files.syncSaleInTx(tx, { companyId, userId }, id, input.attachmentIds);
    const keepCustomer = preserveCustomerSnapshot && prepared.customer.id === sale.customerId;
    await tx.update(sales).set({
      customerId: prepared.customer.id,
      customerKindSnapshot: keepCustomer ? sale.customerKindSnapshot : prepared.customer.kind,
      customerNameSnapshot: keepCustomer ? sale.customerNameSnapshot : prepared.customer.name,
      customerTaxIdSnapshot: keepCustomer ? sale.customerTaxIdSnapshot : prepared.customer.taxId,
      workOrderNumber: input.workOrderNumber ?? null, soldOn: input.soldOn,
      notes: input.notes ?? null, fiscalSeriesId: prepared.fiscalSeriesId,
      ...prepared.totals, version: sale.version + 1, updatedAt: new Date(),
    }).where(eq(sales.id, id));
    if (sale.workOrderNumber !== (input.workOrderNumber ?? null)) await tx.insert(saleReferenceHistory).values({
      companyId, saleId: id, oldWorkOrderNumber: sale.workOrderNumber,
      newWorkOrderNumber: input.workOrderNumber ?? null, actorUserId: userId,
    });
    return this.getInTx(tx, companyId, id);
  }

  private async confirmationFactsInTx(tx: SalesTx, companyId: string, sale: typeof sales.$inferSelect,
    initialReceipts?: ConfirmSaleInput['initialReceipts']) {
    const [customer] = await tx.select().from(customers).where(and(eq(customers.companyId, companyId), eq(customers.id, sale.customerId))).limit(1);
    const items = await tx.select().from(saleItems)
      .where(and(eq(saleItems.companyId, companyId), eq(saleItems.saleId, sale.id))).orderBy(saleItems.position);
    const installments = await tx.select().from(saleInstallments).where(and(eq(saleInstallments.companyId, companyId), eq(saleInstallments.saleId, sale.id))).orderBy(saleInstallments.number);
    const serviceIds = [...new Set(items.map(item => item.serviceId))];
    const activeServices = serviceIds.length ? await tx.select({ id: services.id }).from(services)
      .where(and(eq(services.companyId, companyId), eq(services.status, 'ACTIVE'), inArray(services.id, serviceIds))) : [];
    const activeServiceIds = new Set(activeServices.map(service => service.id));
    const issues = confirmationIssues({
      customerActive: customer?.status === 'ACTIVE',
      soldOn: sale.soldOn,
      totals: { subtotalAmount: sale.subtotalAmount, discountAmount: sale.discountAmount, totalAmount: sale.totalAmount },
      items: items.map(item => ({
        serviceActive: activeServiceIds.has(item.serviceId), serviceName: item.serviceNameSnapshot,
        quantity: item.quantity, unitPrice: item.unitPrice, discountAmount: item.discountAmount,
        grossAmount: item.grossAmount, totalAmount: item.totalAmount,
      })),
      installments: installments.map(part => ({ id: part.id, amount: part.amount, initialReceivedOn: part.initialReceivedOn })),
      initialReceipts: initialReceipts ?? savedInitialReceipts(installments),
    });
    return { customer, installments, issues };
  }

  /** Pendências para confirmar, considerando os recebimentos iniciais marcados nas parcelas. */
  async confirmationIssuesInTx(tx: SalesTx, companyId: string, id: string) {
    const [sale] = await tx.select().from(sales).where(and(eq(sales.companyId, companyId), eq(sales.id, id))).limit(1);
    if (!sale) throw await this.missingSale(tx, companyId, id);
    return (await this.confirmationFactsInTx(tx, companyId, sale)).issues;
  }

  /** Valida e confirma o rascunho dentro da transação recebida. */
  async confirmInTx(tx: SalesTx, actor: Actor, id: string, input: ConfirmSaleInput, entry: string): Promise<{ crm: SaleConfirmedCrmEffect | null }> {
    const { companyId, userId } = actor;
    const { proposal, sale } = await this.lockSaleAndProposalInTx(tx, companyId, id);
    assertDraft(sale, input.expectedVersion);
    await requireMembershipPermission(tx, userId, companyId, 'sales.create', entry, 'write');
    requireInitialReceipts(actor, input.initialReceipts.length, entry);
    const { customer, installments, issues } = await this.confirmationFactsInTx(tx, companyId, sale, input.initialReceipts);
    if (issues.length || !customer) {
      throw new UnprocessableEntityException({
        statusCode: 422, code: 'SALE_NOT_READY', message: issues.map(issue => issue.message).join(' '), errors: issues,
      });
    }
    const codes = paycodes(installments.length);
    for (const [index, part] of installments.entries()) {
      await tx.update(saleInstallments).set({ paycode: codes[index], updatedAt: new Date() }).where(eq(saleInstallments.id, part.id));
      const [receivable] = await tx.insert(receivables).values({ companyId, saleId: id, saleInstallmentId: part.id, originalAmount: part.amount, dueOn: part.dueOn }).returning({ id: receivables.id });
      const initial = input.initialReceipts.find((entry) => entry.installmentId === part.id);
      if (initial) await tx.insert(receivableMovements).values({ companyId, receivableId: receivable.id, kind: 'RECEIPT', amount: initial.amount, paymentMethod: initial.paymentMethod, effectiveOn: initial.receivedOn, createdByUserId: userId });
    }
    await tx.update(sales).set({ status: 'CONFIRMED', customerKindSnapshot: customer.kind, customerNameSnapshot: customer.name,
      customerTaxIdSnapshot: customer.taxId, confirmedAt: new Date(), version: sale.version + 1, updatedAt: new Date(),
    }).where(and(eq(sales.companyId, companyId), eq(sales.id, id)));
    await tx.insert(saleStatusHistory).values({ companyId, saleId: id, fromStatus: 'DRAFT', toStatus: 'CONFIRMED', actorUserId: userId });
    if (sale.workOrderNumber) {
      await tx.insert(saleReferenceHistory).values({
        companyId, saleId: id, oldWorkOrderNumber: null, newWorkOrderNumber: sale.workOrderNumber, actorUserId: userId,
      });
    }
    const crm = proposal ? await markProposalSaleConfirmedInTx(tx, actor, proposal, { saleId: id, orderCode: sale.orderCode }) : null;
    return { crm };
  }

  /** Fluxos que alteram proposta e venda sempre travam a proposta primeiro. */
  async lockSaleAndProposalInTx(tx: SalesTx, companyId: string, id: string) {
    const filter = and(eq(sales.companyId, companyId), eq(sales.id, id));
    const [head] = await tx.select({ sourceProposalId: sales.sourceProposalId }).from(sales).where(filter).limit(1);
    if (!head) throw new NotFoundException('Pedido não encontrado');
    const proposal = head.sourceProposalId ? await lockProposalInTx(tx, companyId, head.sourceProposalId) : null;
    const [sale] = await tx.select().from(sales).where(filter).for('update').limit(1);
    if (!sale) throw new NotFoundException('Pedido não encontrado');
    return { sale, proposal };
  }

  async confirm(actor: Actor, id: string, input: ConfirmSaleInput, entry: string) {
    await this.database.db.transaction((tx) => this.confirmInTx(tx, actor, id, input, entry));
    return this.get(actor.companyId, id);
  }

  /** Corpo de `cancel`, dentro da transação recebida. */
  async cancelInTx(tx: SalesTx, companyId: string, id: string, userId: string, expectedVersion: number, reason: string,
    options: { ignoreSaleEffectOf?: string } = {}): Promise<{ crm: SaleCanceledCrmEffect | null }> {
    const { sale, proposal } = await this.lockSaleAndProposalInTx(tx, companyId, id);
    if (sale.status === 'DRAFT') {
      throw new ConflictException({ statusCode: 409, code: 'SALE_IS_DRAFT', message: 'Use "Descartar rascunho" para excluir este pedido.' });
    }
    if (sale.status === 'CANCELED' || sale.version !== expectedVersion) throw new ConflictException('Pedido não pode ser cancelado nesta versão');
    const fiscalState = await saleFiscalState(tx, companyId, id, options);
    if (!fiscalState.canCancelSale) throw new ConflictException(fiscalState.lockReason);
    const entries = await tx.select({ id: receivables.id }).from(receivables).where(and(eq(receivables.companyId, companyId), eq(receivables.saleId, id)));
    if (entries.length) {
      const movements = await tx.select().from(receivableMovements).where(and(eq(receivableMovements.companyId, companyId), inArray(receivableMovements.receivableId, entries.map((entry) => entry.id))));
      const paid = movements.reduce((sum, entry) => sum + (entry.kind === 'RECEIPT' ? cents(entry.amount) : -cents(entry.amount)), 0n);
      if (paid > 0n) throw new ConflictException('Existem valores recebidos; regularize o financeiro antes de cancelar');
    }
    await tx.update(sales).set({ status: 'CANCELED', canceledAt: new Date(), version: sale.version + 1, updatedAt: new Date() }).where(eq(sales.id, id));
    await tx.insert(saleStatusHistory).values({ companyId, saleId: id, fromStatus: sale.status, toStatus: 'CANCELED', reason, actorUserId: userId });
    const crm = proposal ? await revertProposalConversionInTx(tx, { companyId, userId }, proposal, { saleId: id, orderCode: sale.orderCode }, reason) : null;
    return { crm };
  }

  async cancel(companyId: string, id: string, userId: string, expectedVersion: number, reason: string) {
    await this.database.db.transaction((tx) => this.cancelInTx(tx, companyId, id, userId, expectedVersion, reason));
    return this.get(companyId, id);
  }

  async discardDraft(actor: Actor, id: string, expectedVersion: number, entry: string) {
    const { log } = await this.database.db.transaction((tx) => this.discardDraftInTx(tx, actor, id, expectedVersion, entry));
    this.logger.log(log);
  }

  /** Descarte físico e atômico. O chamador emite o log depois do commit. */
  async discardDraftInTx(tx: SalesTx, actor: Actor, id: string, expectedVersion: number, entry: string): Promise<{ log: SaleDraftDiscardedLog }> {
    const { companyId, userId } = actor;
    const { sale, proposal } = await this.lockSaleAndProposalInTx(tx, companyId, id);
    assertDraft(sale, expectedVersion);
    requirePermission(actor, sale.createdByUserId === userId ? 'sales.create' : 'sales.delete', entry);
    const [emission] = await tx.select({ id: nfseEmissionRequests.id }).from(nfseEmissionRequests)
      .where(and(eq(nfseEmissionRequests.companyId, companyId), eq(nfseEmissionRequests.saleId, id))).limit(1);
    const [dps] = await tx.select({ id: nfseDps.id }).from(nfseDps)
      .where(and(eq(nfseDps.companyId, companyId), eq(nfseDps.sourceSaleId, id))).limit(1);
    if (emission || dps) {
      throw new ConflictException({
        statusCode: 409, code: 'SALE_HAS_FISCAL_RECORDS', message: 'Este rascunho tem registros fiscais e não pode ser descartado.',
      });
    }
    const [receivable] = await tx.select({ id: receivables.id }).from(receivables)
      .where(and(eq(receivables.companyId, companyId), eq(receivables.saleId, id))).limit(1);
    if (receivable) {
      throw new ConflictException({
        statusCode: 409, code: 'SALE_HAS_RECEIVABLES', message: 'Este rascunho tem contas a receber e não pode ser descartado.',
      });
    }

    await this.files.releaseSaleFilesInTx(tx, companyId, id);
    await tx.delete(nfsePreviews).where(and(eq(nfsePreviews.companyId, companyId), eq(nfsePreviews.saleId, id)));
    await tx.delete(saleStatusHistory).where(and(eq(saleStatusHistory.companyId, companyId), eq(saleStatusHistory.saleId, id)));
    await tx.delete(saleReferenceHistory).where(and(eq(saleReferenceHistory.companyId, companyId), eq(saleReferenceHistory.saleId, id)));
    await tx.delete(saleInstallments).where(and(eq(saleInstallments.companyId, companyId), eq(saleInstallments.saleId, id)));
    await tx.delete(saleItems).where(and(eq(saleItems.companyId, companyId), eq(saleItems.saleId, id)));
    await tx.delete(sales).where(and(eq(sales.companyId, companyId), eq(sales.id, id)));
    await tx.update(saleOrderCodes).set({ discardedAt: new Date(), discardedByUserId: userId })
      .where(and(eq(saleOrderCodes.companyId, companyId), eq(saleOrderCodes.orderCode, sale.orderCode)));
    if (proposal) await recordSaleDraftDiscardedInTx(tx, actor, proposal, { saleId: id, orderCode: sale.orderCode });
    return { log: { event: 'sale_draft_discarded', companyId, saleId: id, orderCode: sale.orderCode, userId, sourceProposalId: sale.sourceProposalId } };
  }

  /** Regras para a venda receber anexos (permissão, situação e trava fiscal), sob a trava da venda. Devolve a venda. */
  async assertCanAttachInTx(tx: SalesTx, actor: Actor, saleId: string, entry: string) {
    const { companyId } = actor;
    const { sale } = await this.lockSaleAndProposalInTx(tx, companyId, saleId);
    requirePermission(actor, 'sales.attachments_view', entry);
    if (sale.status === 'CANCELED') throw new ConflictException('Pedido cancelado não recebe anexos');
    if (sale.status === 'DRAFT') {
      requirePermission(actor, 'sales.create', entry);
    } else {
      requirePermission(actor, 'sales.edit', entry);
      const fiscalState = await saleFiscalState(tx, companyId, saleId);
      if (!fiscalState.canEditSale) throw new ConflictException(fiscalState.lockReason);
    }
    return sale;
  }

  /** Acrescenta anexos sob a trava da venda e incrementa a versão usada pelo pedido. */
  async attachFilesInTx(tx: SalesTx, actor: Actor, saleId: string, fileIds: string[], entry: string) {
    const { companyId, userId } = actor;
    const sale = await this.assertCanAttachInTx(tx, actor, saleId, entry);
    const files = await this.files.attachToSaleInTx(tx, { companyId, userId }, saleId, fileIds);
    const [updated] = await tx.update(sales).set({ version: sale.version + 1, updatedAt: new Date() })
      .where(and(eq(sales.companyId, companyId), eq(sales.id, saleId))).returning();
    return { sale: updated, files };
  }

  async history(companyId: string, id: string) {
    await this.get(companyId, id);
    const [statuses, references] = await Promise.all([
      this.database.db.select().from(saleStatusHistory).where(and(eq(saleStatusHistory.companyId, companyId), eq(saleStatusHistory.saleId, id))).orderBy(saleStatusHistory.occurredAt),
      this.database.db.select().from(saleReferenceHistory).where(and(eq(saleReferenceHistory.companyId, companyId), eq(saleReferenceHistory.saleId, id))).orderBy(saleReferenceHistory.occurredAt),
    ]);
    return { statuses, references };
  }
}
