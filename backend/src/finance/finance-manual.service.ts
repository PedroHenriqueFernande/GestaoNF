import {
  BadRequestException, ConflictException, HttpException, Inject, Injectable, InternalServerErrorException, Logger, NotFoundException,
} from '@nestjs/common';
import {
  companies, customers, financeManualCommands, financeManualEntries, financeManualInstallments, financeManualMovements,
} from '@gestaonf/database/schema';
import type { PermissionKey } from '@gestaonf/permissions';
import { and, eq, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { createHash, randomUUID } from 'node:crypto';
import type { z } from 'zod';
import { buildManualSchedule } from '../../../shared/finance/manual-schedule.js';
import { DatabaseService } from '../database/database.module.js';
import type { Actor } from '../permissions/actor.js';
import { requireMembershipPolicy } from '../permissions/permission-resolver.js';
import { companyToday } from './finance-company-date.js';
import { financeManualLiveSettlement } from './finance-manual-movements.js';
import {
  manualCreatePermissions, manualCreateResult, manualMovementResult, manualReversePermissions, manualSettlePermissions,
  type ManualCreateInput, type ManualReverseInput, type ManualSettleInput,
} from './finance-manual.schemas.js';

type Tx = Parameters<Parameters<DatabaseService['db']['transaction']>[0]>[0];
type MovementCommand = { operation: 'SETTLE'; input: ManualSettleInput } | { operation: 'REVERSE'; input: ManualReverseInput };
type CommandOptions = {
  key: string;
  operation: 'CREATE' | MovementCommand['operation'];
  target: string;
  payload: readonly unknown[];
  permissions: readonly PermissionKey[];
  entry: string;
};

function invalidField(path: string, message: string) {
  return new BadRequestException({ message: 'Dados inválidos', errors: [{ path, message }] });
}

function verifyEffectiveDate(effectiveOn: string, today: string, field: 'settledOn' | 'effectiveOn') {
  if (effectiveOn > today) throw invalidField(field, 'A data da baixa não pode ser posterior a hoje na empresa.');
}

const installmentMissing = () => new NotFoundException('Parcela manual não encontrada no Financeiro');

@Injectable()
export class FinanceManualService {
  private readonly logger = new Logger(FinanceManualService.name);

  constructor(@Inject(DatabaseService) private readonly database: DatabaseService) {}

  private async command<Result extends Record<string, string | string[]>>(
    actor: Actor,
    options: CommandOptions,
    schema: z.ZodType<Result>,
    prepare: (tx: Tx) => Promise<Result | null> | Result,
    write: (tx: Tx, result: Result, authorize: () => Promise<void>) => Promise<void>,
  ): Promise<Result> {
    const { companyId, userId } = actor;
    const { key, operation, target, payload, permissions, entry } = options;
    const requestHash = createHash('sha256').update(JSON.stringify([operation, userId, target, payload])).digest('hex');
    try {
      const { result, applied } = await this.database.db.transaction(async (tx) => {
        const authorize = async () => {
          await requireMembershipPolicy(tx, userId, companyId, { kind: 'all', keys: permissions }, entry, 'write');
        };
        await authorize();
        const proposed = await prepare(tx);
        const [reserved] = await tx.insert(financeManualCommands)
          .values({ companyId, idempotencyKey: key, actorUserId: userId, requestHash, result: proposed ?? {} })
          .onConflictDoNothing({ target: [financeManualCommands.companyId, financeManualCommands.idempotencyKey] })
          .returning({ idempotencyKey: financeManualCommands.idempotencyKey });
        if (!reserved) {
          // INSERT pode esperar a transação concorrente. A segunda instrução enxerga o resultado confirmado.
          await authorize();
          const [previous] = await tx.select().from(financeManualCommands).where(and(
            eq(financeManualCommands.companyId, companyId), eq(financeManualCommands.idempotencyKey, key),
          )).limit(1);
          if (!previous) throw new Error('Reserva de lançamento manual ausente');
          if (previous.actorUserId !== userId || previous.requestHash !== requestHash) {
            throw new ConflictException('Idempotency-Key já utilizada com outro conteúdo');
          }
          return { result: schema.parse(previous.result), applied: false };
        }
        if (!proposed) throw installmentMissing();
        await write(tx, proposed, authorize);
        return { result: proposed, applied: true };
      }, { isolationLevel: 'read committed' });
      if (applied) this.logger.log({ event: 'finance_manual_command_applied', operation, companyId, userId, ...result });
      return result;
    } catch (error) {
      if (error instanceof HttpException) throw error;
      // Erros do banco podem conter o SQL e os valores dos campos enviados.
      this.logger.error({ event: 'finance_manual_command_failed', operation, companyId, userId, target });
      throw new InternalServerErrorException('Não foi possível gravar a operação no Financeiro.');
    }
  }

  create(actor: Actor, key: string, input: ManualCreateInput, entry: string) {
    const { companyId, userId } = actor;
    const schedule = buildManualSchedule(input.totalAmount, input.installmentCount, input.firstDueOn);
    if (!schedule.ok) throw invalidField(schedule.field, schedule.message);
    const permissions = input.settledOn ? [...manualCreatePermissions, 'finance.manual_settle'] as const : manualCreatePermissions;
    return this.command(actor, {
      key, operation: 'CREATE', target: input.customerId, permissions, entry,
      payload: [input.type, input.totalAmount, input.installmentCount, input.postedOn, input.firstDueOn, input.notes, input.settledOn ?? null],
    }, manualCreateResult, () => ({ entryId: randomUUID(), installmentIds: schedule.items.map(() => randomUUID()) }), async (tx, result, authorize) => {
      const [customer] = await tx.select({ name: customers.name, status: customers.status }).from(customers)
        .where(and(eq(customers.companyId, companyId), eq(customers.id, input.customerId))).for('share').limit(1);
      await authorize();
      if (!customer || customer.status !== 'ACTIVE') {
        throw invalidField('customerId', 'Selecione um cliente ou recebedor ativo desta empresa.');
      }
      const settledOn = input.settledOn;
      if (settledOn) verifyEffectiveDate(settledOn, await companyToday(tx, companyId), 'settledOn');
      await tx.insert(financeManualEntries).values({
        id: result.entryId, companyId, customerId: input.customerId, customerNameSnapshot: customer.name, type: input.type,
        totalAmount: input.totalAmount, installmentCount: input.installmentCount, postedOn: input.postedOn, notes: input.notes,
        createdByUserId: userId, createdAt: sql`clock_timestamp()`,
      });
      await tx.insert(financeManualInstallments).values(schedule.items.map((item, index) => ({
        ...item, id: result.installmentIds[index], companyId, entryId: result.entryId,
      })));
      if (settledOn) {
        await tx.insert(financeManualMovements).values({
          id: randomUUID(), companyId, installmentId: result.installmentIds[0], kind: 'SETTLEMENT', amount: schedule.items[0].amount,
          effectiveOn: settledOn, createdByUserId: userId, recordedAt: sql`clock_timestamp()`,
        });
      }
    });
  }

  settle(actor: Actor, installmentId: string, key: string, input: ManualSettleInput, entry: string) {
    return this.move(actor, installmentId, key, { operation: 'SETTLE', input }, entry);
  }

  reverse(actor: Actor, installmentId: string, key: string, input: ManualReverseInput, entry: string) {
    return this.move(actor, installmentId, key, { operation: 'REVERSE', input }, entry);
  }

  private move(actor: Actor, installmentId: string, key: string, movement: MovementCommand, entry: string) {
    const { companyId, userId } = actor;
    const scope = and(eq(financeManualInstallments.companyId, companyId), eq(financeManualInstallments.id, installmentId));
    const movingSettlement = movement.operation === 'SETTLE';
    return this.command(actor, {
      key, operation: movement.operation, entry, target: installmentId,
      permissions: movingSettlement ? manualSettlePermissions : manualReversePermissions,
      payload: movingSettlement ? [movement.input.effectiveOn] : [movement.input.movementId, movement.input.reason],
    }, manualMovementResult, async (tx) => {
      const [installment] = await tx.select({ entryId: financeManualInstallments.entryId }).from(financeManualInstallments)
        .where(scope).limit(1);
      return installment ? { entryId: installment.entryId, installmentId, movementId: randomUUID() } : null;
    }, async (tx, result, authorize) => {
      const [installment] = await tx.select({ amount: financeManualInstallments.amount }).from(financeManualInstallments)
        .where(scope).for('update').limit(1);
      await authorize();
      if (!installment) throw installmentMissing();
      const [live] = await tx.select({ id: financeManualMovements.id, amount: financeManualMovements.amount }).from(financeManualMovements)
        .where(and(eq(financeManualMovements.companyId, companyId), eq(financeManualMovements.installmentId, installmentId), financeManualLiveSettlement())).limit(1);
      const today = await companyToday(tx, companyId);
      const common = { id: result.movementId, companyId, installmentId, createdByUserId: userId, recordedAt: sql`clock_timestamp()` };
      if (movement.operation === 'SETTLE') {
        if (live) throw new ConflictException('Esta parcela já possui uma baixa vigente.');
        verifyEffectiveDate(movement.input.effectiveOn, today, 'effectiveOn');
        await tx.insert(financeManualMovements).values({
          ...common, kind: 'SETTLEMENT', amount: installment.amount, effectiveOn: movement.input.effectiveOn,
        });
      } else {
        if (!live || live.id !== movement.input.movementId) throw new ConflictException('A baixa informada não está vigente nesta parcela.');
        await tx.insert(financeManualMovements).values({
          ...common, kind: 'REVERSAL', amount: live.amount, effectiveOn: today, reversesMovementId: live.id, reason: movement.input.reason,
        });
      }
    });
  }

  async detail(companyId: string, installmentId: string) {
    const entries = financeManualEntries;
    const installments = financeManualInstallments;
    const movements = financeManualMovements;
    return this.database.db.transaction(async (tx) => {
      const [installment] = await tx.select({
        installmentId: installments.id, entryId: entries.id, companyId: entries.companyId, companyName: companies.tradeName,
        number: installments.number, installmentCount: entries.installmentCount, type: entries.type,
        customerId: entries.customerId, customerName: entries.customerNameSnapshot, amount: installments.amount,
        postedOn: entries.postedOn, dueOn: installments.dueOn, notes: entries.notes,
        createdAt: entries.createdAt, createdByUserId: entries.createdByUserId,
      }).from(installments)
        .innerJoin(entries, and(eq(entries.companyId, installments.companyId), eq(entries.id, installments.entryId)))
        .innerJoin(companies, eq(companies.id, entries.companyId))
        .where(and(eq(installments.companyId, companyId), eq(installments.id, installmentId))).limit(1);
      if (!installment) throw installmentMissing();

      const history = await tx.select({
        id: movements.id, kind: movements.kind, amount: movements.amount, effectiveOn: movements.effectiveOn,
        createdByUserId: movements.createdByUserId, recordedAt: movements.recordedAt,
        reversesMovementId: movements.reversesMovementId, reason: movements.reason, isLive: financeManualLiveSettlement(),
      }).from(movements)
        .where(and(eq(movements.companyId, companyId), eq(movements.installmentId, installmentId)))
        .orderBy(movements.recordedAt, movements.id);
      const liveMovementId = history.find(({ isLive }) => isLive)?.id ?? null;
      const today = await companyToday(tx, companyId);
      return {
        ...installment, settlement: liveMovementId ? 'PAID' : 'PENDING',
        isOverdue: liveMovementId === null && installment.dueOn < today,
        liveMovementId, movements: history.map(({ isLive: _isLive, ...movement }) => movement),
      };
    }, { isolationLevel: 'repeatable read', accessMode: 'read only' });
  }
}
