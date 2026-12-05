import { BadRequestException, ConflictException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { customers } from '@gestaonf/database/schema';
import { and, count, eq, ilike, inArray, or, type SQL } from 'drizzle-orm';
import type { z } from 'zod';
import { DatabaseService } from '../database/database.module.js';
import { isUniqueViolation } from '../common/validate.js';
import { requirePermission, type Actor } from '../permissions/actor.js';
import { createCustomerSchema, listCustomersSchema, updateCustomerSchema } from './customers.schemas.js';
import { customerKindFromTaxId } from './tax-id.js';

type CreateCustomer = z.output<typeof createCustomerSchema>;
type UpdateCustomer = z.output<typeof updateCustomerSchema>;
type ListCustomers = z.output<typeof listCustomersSchema>;

/** A situação e os dados do cliente têm permissões próprias. */
function requireCustomerChange(actor: Actor, before: { status: string }, input: UpdateCustomer, entry: string) {
  const { status, ...fields } = input;
  if (status !== undefined && status !== before.status) requirePermission(actor, 'customers.deactivate', entry);
  if (Object.keys(fields).length > 0) requirePermission(actor, 'customers.edit', entry);
}

@Injectable()
export class CustomersService {
  constructor(@Inject(DatabaseService) private readonly database: DatabaseService) {}

  async create(companyId: string, userId: string, input: CreateCustomer) {
    try {
      return await this.createInTx(this.database.db, companyId, userId, input);
    } catch (error) {
      if (isUniqueViolation(error)) throw new ConflictException('CPF/CNPJ já cadastrado nesta empresa');
      throw error;
    }
  }

  async createInTx(db: DatabaseService['db'] | Parameters<Parameters<DatabaseService['db']['transaction']>[0]>[0], companyId: string, userId: string, input: CreateCustomer) {
    const kind = input.taxId ? customerKindFromTaxId(input.taxId) : null;
    if (kind !== 'PJ' && input.tradeName) throw new BadRequestException('Nome fantasia exige CNPJ válido');
    this.validateFiscalData(input);
    try {
      const [customer] = await db.insert(customers).values({ ...input, isSupplier: input.isSupplier ?? false, kind, companyId, createdByUserId: userId }).returning();
      return customer;
    } catch (error) {
      // Dentro de uma transação Postgres o erro a aborta; quem chama deve relançar e não reutilizar o tx.
      if (isUniqueViolation(error)) throw new ConflictException('CPF/CNPJ já cadastrado nesta empresa');
      throw error;
    }
  }

  async list(companyId: string, input: ListCustomers) {
    return this.listForCompanies([companyId], input);
  }

  async listForCompanies(companyIds: readonly string[], input: ListCustomers) {
    const conditions: SQL[] = [inArray(customers.companyId, [...companyIds])];
    if (input.status !== 'ALL') conditions.push(eq(customers.status, input.status));
    if (input.search) {
      const escapeLike = (value: string) => `%${value.replace(/[\\%_]/g, '\\$&')}%`;
      const namePattern = escapeLike(input.search);
      const documentPattern = escapeLike(input.search.toUpperCase().replace(/[.\-/\s]/g, ''));
      const phoneDigits = input.search.replace(/\D/g, '');
      conditions.push(or(
        ilike(customers.name, namePattern),
        ilike(customers.tradeName, namePattern),
        ilike(customers.taxId, documentPattern),
        ...(phoneDigits ? [ilike(customers.phone, escapeLike(phoneDigits))] : []),
      )!);
    }
    const filter = and(...conditions);
    const [items, [total]] = await Promise.all([
      this.database.db.select().from(customers).where(filter).orderBy(customers.name, customers.id).limit(input.limit).offset(input.offset),
      this.database.db.select({ count: count() }).from(customers).where(filter),
    ]);
    return { items, total: total.count, limit: input.limit, offset: input.offset };
  }

  async get(companyId: string, id: string) {
    const [customer] = await this.database.db.select().from(customers).where(and(eq(customers.companyId, companyId), eq(customers.id, id))).limit(1);
    if (!customer) throw new NotFoundException('Cliente não encontrado');
    return customer;
  }

  /** Altera dentro da transação recebida; devolve a linha antes e depois. Duplicidade vira ConflictException. */
  async updateInTx(db: DatabaseService['db'] | Parameters<Parameters<DatabaseService['db']['transaction']>[0]>[0], actor: Actor, id: string, input: UpdateCustomer, entry: string) {
    const companyId = actor.companyId;
    const [existing] = await db.select().from(customers).where(and(eq(customers.companyId, companyId), eq(customers.id, id))).for('update');
    if (!existing) throw new NotFoundException('Cliente não encontrado');
    requireCustomerChange(actor, existing, input, entry);
    const taxId = input.taxId === undefined ? existing.taxId : input.taxId;
    const kind = taxId ? customerKindFromTaxId(taxId) : null;
    const tradeName = kind === 'PF' ? null : input.tradeName === undefined ? existing.tradeName : input.tradeName;
    if (kind !== 'PJ' && input.tradeName) throw new BadRequestException('Nome fantasia exige CNPJ válido');
    const merged = { ...existing, ...input, kind, tradeName };
    this.validateFiscalData(merged);
    try {
      const { isSupplier, ...fields } = input;
      const [customer] = await db.update(customers).set({
        ...fields,
        ...(isSupplier !== undefined ? { isSupplier } : {}),
        kind,
        tradeName,
        updatedAt: new Date(),
      })
        .where(and(eq(customers.companyId, companyId), eq(customers.id, id))).returning();
      return { before: existing, after: customer };
    } catch (error) {
      if (isUniqueViolation(error)) throw new ConflictException('CPF/CNPJ já cadastrado nesta empresa');
      throw error;
    }
  }

  async update(actor: Actor, id: string, input: UpdateCustomer, entry: string) {
    return (await this.database.db.transaction((tx) => this.updateInTx(tx, actor, id, input, entry))).after;
  }

  private validateFiscalData(input: { foreignTaxId?: string | null; noForeignTaxIdReason?: string | null }) {
    if (input.foreignTaxId && input.noForeignTaxIdReason) throw new BadRequestException('Informe o documento fiscal estrangeiro ou o motivo da ausência, nunca os dois ao mesmo tempo.');
  }

  async remove(companyId: string, id: string) {
    const [customer] = await this.database.db.update(customers).set({ status: 'INACTIVE', updatedAt: new Date() })
      .where(and(eq(customers.companyId, companyId), eq(customers.id, id))).returning({ id: customers.id });
    if (!customer) throw new NotFoundException('Cliente não encontrado');
  }
}
