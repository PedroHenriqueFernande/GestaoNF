/**
 * Checkout e "Pagar agora" (Spec 9, 14; RN-03, RN-04, RN-06, RN-08, RN-14, RN-16, RN-19, Q5).
 * Três fases: (1) transação curta sem chamada externa grava plano, cobrança e autorização; (2) `issueCharge` fala com o Asaas fora de transação;
 * (3) a resposta é a `ChargeView` lida do banco. `AsaasUncertain` nunca leva a recriação: a cobrança fica UNKNOWN para o reconciliador.
 */
import { Inject, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { sql, type SQL } from 'drizzle-orm';
import { createHash } from 'node:crypto';
import { AccountsService } from '../accounts/accounts.service.js';
import type { AccountTx } from '../accounts/account-policy.js';
import { DatabaseService } from '../database/database.module.js';
import { RequestThrottleService } from '../common/request-throttle.service.js';
import { RATE_LIMITS } from '../common/rate-limits.js';
import { assertCompanyLimit } from '../permissions/company-limit.js';
import { EmailsService } from '../emails/emails.service.js';
import { isValidCnpj } from '../customers/tax-id.js';
import { violatedConstraint } from '../common/validate.js';
import { AsaasRejected, AsaasUncertain, type AsaasAuthorization, type AsaasClient } from './asaas.client.js';
import { addDays, anchorDayOf, nextDueAfter, startOfDaySP, todayInSaoPaulo, type LocalDate } from './billing-calendar.js';
import { raiseBillingAlert } from './billing-alerts.js';
import { applyPlanClock, planEvent } from './billing-clock.js';
import {
  BillingDisabledException, CompanyHasPlanException, GatewayUnavailableException, IdempotencyConflictException, InvalidTaxIdException, NothingToPayException,
  PendingLimitException, TaxIdInUseException, TaxIdSupportOnlyException,
} from './billing-errors.js';
import { runAsAccountOwner, runAsPlanJob } from './billing-context.js';
import { assertPlanOwner, ownedAccountOfCompany } from './billing-owner.js';
import { periodDebitMode, payNowAllowed, planStanding } from './billing-standing.js';
import { chargeViewFor, planSelect, selfServiceTaxId, snapshotOf, type PlanRow } from './billing-views.js';
import { PLAN_PRICE_CENTS, type BillingConfig } from './billing.config.js';
import { ASAAS_CLIENT, BILLING_CONFIG } from './billing.tokens.js';

/**
 * Reserva, lugar único (Spec 6, RN-14): cobrança FALLBACK `CREATING` do período, para quando não há instrução viva. O INSERT é idempotente
 * (`billing_charges_open_period_uq`). A emissão (`issueCharge`) fica com quem chamou, depois do commit. Devolve o id, ou null se já há cobrança aberta.
 */
export async function insertFallback(tx: AccountTx, planId: string, period: LocalDate): Promise<string | null> {
  const [charge] = await tx.execute<{ id: string }>(sql`INSERT INTO billing_charges (plan_id, period_due_date, kind, status, amount_cents)
    VALUES (${planId}, ${period}, 'FALLBACK', 'CREATING', ${PLAN_PRICE_CENTS}) ON CONFLICT DO NOTHING RETURNING id`);
  if (!charge) return null;
  await planEvent(tx, planId, charge.id, 'FALLBACK_CREATED', 'SYSTEM', { periodDueDate: period });
  return charge.id;
}

export type CheckoutInput = { taxId: string; tradeName: string } | { companyId: string };
type Picked = { chargeId: string; issue: boolean };
type OpenCharge = { id: string; kind: string; status: string; qr_payload: string | null; qr_expires_at: Date | null; asaas_payment_id: string | null };
type IssueRow = { id: string; plan_id: string; kind: string; status: string; period_due_date: string; plan_name: string | null; tax_id: string | null; asaas_customer_id: string | null;
  owner_email: string; auth_id: string | null; contract_id: string | null; start_date: string | null };

const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');
const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
/** Um QR que vence em menos de 2 minutos não serve: o titular não teria tempo de pagar. */
const QR_MIN_VALIDITY_MS = 120_000;
const IMMEDIATE_QR_FALLBACK_MS = 3_600_000;

/**
 * Lugar único da conversão do `expirationDate` do `pixQrCode`. A Etapa 0 mostrou "AAAA-MM-DD HH:mm:ss" na hora de SP, sem fuso (T4).
 * Só data: vale até o fim desse dia. Outro formato: null (quem chama registra o erro).
 */
export function qrExpiryOf(expirationDate: string): Date | null {
  const full = /^(\d{4}-\d{2}-\d{2}) (\d{2}):(\d{2}):(\d{2})$/.exec(expirationDate);
  try {
    if (full) return new Date(startOfDaySP(full[1]).getTime() + (Number(full[2]) * 3600 + Number(full[3]) * 60 + Number(full[4])) * 1000);
    if (/^\d{4}-\d{2}-\d{2}$/.test(expirationDate)) return startOfDaySP(addDays(expirationDate, 1));
  } catch {
    return null; // data inexistente (ex.: 2027-02-31): trata como formato inesperado
  }
  return null;
}

@Injectable()
export class BillingCheckoutService {
  private readonly logger = new Logger(BillingCheckoutService.name);
  /** Pausa antes da repetição do pixQrCode logo depois do createPayment (T5). Público para o teste zerá-la. */
  qrRetryDelayMs = 2000;
  /** Quem reaproveita uma cobrança em CREATING de outra requisição espera a emissão (intervalo e teto), para devolver o mesmo QR. */
  issueWaitStepMs = 50;
  issueWaitMaxMs = 3000;

  constructor(
    @Inject(DatabaseService) private readonly database: DatabaseService,
    @Inject(ASAAS_CLIENT) private readonly asaas: AsaasClient | null,
    @Inject(BILLING_CONFIG) private readonly config: BillingConfig | null,
    @Inject(AccountsService) private readonly accounts: AccountsService,
    @Inject(RequestThrottleService) private readonly throttle: RequestThrottleService,
    @Inject(EmailsService) private readonly emails: EmailsService,
  ) {}

  private enabled() {
    if (!this.config || !this.asaas) throw new BillingDisabledException();
    return { config: this.config, asaas: this.asaas };
  }

  // ---------------------------------------------------------------------------------------------------------------- checkout

  async checkout(userId: string, input: CheckoutInput, key: string, now: Date) {
    this.enabled();
    await this.throttle.consume(RATE_LIMITS.billingCheckoutUser, userId);
    const canonical = 'companyId' in input ? { companyId: input.companyId } : { taxId: input.taxId.toUpperCase(), tradeName: input.tradeName };
    const start = (tx: AccountTx) => this.startCheckout(tx, userId, canonical, key, sha256(JSON.stringify(canonical)), now);
    // Spec RLS 01 (E19): empresa existente roda no contexto da contratação do titular (companies sob RLS); empresa nova, no contexto de usuário.
    const picked = 'companyId' in input
      ? await runAsAccountOwner(userId, await ownedAccountOfCompany(this.database.db, userId, input.companyId), () => this.database.db.transaction(start))
      : await this.database.db.transaction(start);
    if (picked.issue) this.logger.log({ event: 'billing_checkout_started', chargeId: picked.chargeId });
    return this.finish(picked, now);
  }

  private async startCheckout(tx: AccountTx, userId: string, input: CheckoutInput, key: string, hash: string, now: Date): Promise<Picked> {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`billing-checkout:${userId}`},0))`);
    const [previous] = await tx.execute<{ plan_id: string; request_hash: string; state: string }>(sql`SELECT r.plan_id, r.request_hash, cp.state FROM billing_checkout_requests r
      JOIN company_plans cp ON cp.id = r.plan_id WHERE r.user_id = ${userId} AND r.request_key = ${key}`);
    if (previous) {
      if (previous.request_hash !== hash) throw new IdempotencyConflictException();
      return this.resumePlan(tx, previous.plan_id, previous.state, userId, now);
    }
    // Toda saída que devolve um plano, criado ou reaproveitado, grava a chave (o advisory lock do titular serializa).
    const { planId, picked } = await this.chooseCheckoutPlan(tx, userId, input, now);
    await tx.execute(sql`INSERT INTO billing_checkout_requests (user_id, request_key, request_hash, plan_id) VALUES (${userId}, ${key}, ${hash}, ${planId})`);
    return picked;
  }

  private async chooseCheckoutPlan(tx: AccountTx, userId: string, input: CheckoutInput, now: Date): Promise<{ planId: string; picked: Picked }> {
    if ('companyId' in input) {
      const [company] = await tx.execute<{ id: string; account_id: string; tax_id: string | null }>(sql`SELECT c.id, c.account_id, c.tax_id FROM companies c
        JOIN accounts a ON a.id = c.account_id WHERE c.id = ${input.companyId} AND a.owner_user_id = ${userId} FOR UPDATE OF c`);
      if (!company) throw new NotFoundException('Empresa não encontrada');
      if (!selfServiceTaxId(company.tax_id)) throw new TaxIdSupportOnlyException(); // RN-06a, antes de olhar o plano vigente
      const [current] = await tx.execute<{ id: string; state: string }>(sql`SELECT id, state FROM company_plans WHERE company_id = ${company.id} AND state IN ('PENDING','ACTIVE','EXEMPT')`);
      if (current) {
        if (current.state !== 'PENDING') throw new CompanyHasPlanException();
        return { planId: current.id, picked: await this.resumePlan(tx, current.id, current.state, userId, now) };
      }
      const planId = await this.insertPlan(tx, sql`${company.account_id}, ${company.id}, ${company.tax_id}, NULL`, userId);
      return { planId, picked: await this.newCharge(tx, planId, 'PENDING', null, null, userId, now, 'CHECKOUT_STARTED') };
    }

    // Empresa nova: só CNPJ (RN-06a). O CPF existe apenas por exceção do suporte.
    if (input.taxId.length !== 14 || !isValidCnpj(input.taxId)) throw new InvalidTaxIdException();
    const [own] = await tx.execute<{ id: string; state: string }>(sql`SELECT cp.id, cp.state FROM company_plans cp JOIN accounts a ON a.id = cp.account_id
      WHERE cp.tax_id = ${input.taxId} AND cp.state = 'PENDING' AND NOT cp.tax_id_exception AND a.owner_user_id = ${userId}`);
    if (own) return { planId: own.id, picked: await this.resumePlan(tx, own.id, own.state, userId, now) };
    const accountId = await this.accounts.defaultPlansAccount(tx, userId, input.tradeName);
    const [{ pending }] = await tx.execute<{ pending: number }>(sql`SELECT count(*)::int AS pending FROM company_plans WHERE account_id = ${accountId} AND state = 'PENDING'`);
    if (pending >= 3) throw new PendingLimitException();
    // B1 (Spec Planos 11.1, E19): o limite de empresas do usuário vale já no checkout da empresa nova; o pagamento recebido nunca é recusado (billing-payment.ts).
    await assertCompanyLimit(tx, userId, 'create', [], 1);
    const planId = await this.insertPlan(tx, sql`${accountId}, NULL, ${input.taxId}, ${input.tradeName}`, userId);
    return { planId, picked: await this.newCharge(tx, planId, 'PENDING', null, null, userId, now, 'CHECKOUT_STARTED') };
  }

  private async insertPlan(tx: AccountTx, values: SQL, userId: string): Promise<string> {
    try {
      const [plan] = await tx.execute<{ id: string }>(sql`INSERT INTO company_plans (account_id, company_id, tax_id, requested_trade_name, state, created_by_user_id)
        VALUES (${values}, 'PENDING', ${userId}) RETURNING id`);
      return plan.id;
    } catch (error) {
      if (violatedConstraint(error) === 'company_plans_tax_id_current_uq') throw new TaxIdInUseException();
      if (violatedConstraint(error) === 'company_plans_company_current_uq') throw new CompanyHasPlanException();
      throw error;
    }
  }

  /** Plano já existente (repetição da chave, ou PENDING do próprio titular): devolve a cobrança aberta, ou cria outra se não há. */
  private async resumePlan(tx: AccountTx, planId: string, state: string, userId: string, now: Date): Promise<Picked> {
    if (state !== 'PENDING') {
      const [first] = await tx.execute<{ id: string }>(sql`SELECT id FROM billing_charges WHERE plan_id = ${planId} AND kind = 'FIRST' ORDER BY created_at DESC LIMIT 1`);
      if (!first) throw new NotFoundException('Cobrança não encontrada');
      return { chargeId: first.id, issue: false };
    }
    await tx.execute(sql`SELECT id FROM company_plans WHERE id = ${planId} FOR UPDATE`);
    return this.pickOrCreateCharge(tx, planId, 'PENDING', null, null, userId, now, 'CHECKOUT_STARTED');
  }

  // ---------------------------------------------------------------------------------------------------------------- pagar agora

  /** POST /billing/plans/:id/pay (Spec 9, RN-14, RN-16). */
  async pay(userId: string, planId: string, key: string, now: Date) {
    this.enabled();
    await this.throttle.consume(RATE_LIMITS.billingPayUser, userId);
    const accountId = await assertPlanOwner(this.database.db, planId, userId);
    const picked = await runAsAccountOwner(userId, accountId, () => this.database.db.transaction(tx => this.startPay(tx, userId, planId, key, sha256(planId), now)));
    return this.finish(picked, now);
  }

  private async startPay(tx: AccountTx, userId: string, planId: string, key: string, hash: string, now: Date): Promise<Picked> {
    const locked = await applyPlanClock(tx, planId, now); // trava o plano antes de qualquer cobrança
    if (!locked) throw new NotFoundException('Plano não encontrado');
    const [replay] = await tx.execute<{ id: string; request_hash: string }>(sql`SELECT id, request_hash FROM billing_charges WHERE plan_id = ${planId} AND request_key = ${key}`);
    if (replay) {
      if (replay.request_hash !== hash) throw new IdempotencyConflictException();
      return { chargeId: replay.id, issue: false };
    }
    const [row] = await tx.execute<PlanRow>(sql`${planSelect} WHERE cp.id = ${planId}`);
    const mode = periodDebitMode(row.debit_mode, row.manual_period);
    if (!payNowAllowed(planStanding(snapshotOf(row), now), mode, row.automatic_refused)) throw new NothingToPayException();

    const stamp = async (chargeId: string) => {
      await tx.execute(sql`UPDATE billing_charges SET request_key = ${key}, request_hash = ${hash}, requested_by_user_id = coalesce(requested_by_user_id, ${userId}), updated_at = now()
        WHERE id = ${chargeId} AND request_key IS NULL`);
      await planEvent(tx, planId, chargeId, 'PAY_NOW_REQUESTED', 'USER', {}, userId);
      return { chargeId, issue: false };
    };
    // 1. Débito automático recusado: a cobrança AUTOMATIC do período, com o QR do próprio pagamento da instrução.
    if (mode === 'AUTOMATIC') {
      const [auto] = await tx.execute<{ id: string }>(sql`SELECT id FROM billing_charges WHERE plan_id = ${planId} AND kind = 'AUTOMATIC' AND period_due_date = ${row.current_due_date}
        AND status = 'AWAITING_PAYMENT' AND last_error = 'INSTRUCTION_REFUSED'`);
      if (!auto) throw new NothingToPayException();
      return stamp(auto.id);
    }
    // 2. Reserva (FALLBACK) aberta no período: sempre reaproveitada.
    const [fallback] = await tx.execute<{ id: string }>(sql`SELECT id FROM billing_charges WHERE plan_id = ${planId} AND kind = 'FALLBACK' AND period_due_date = ${row.current_due_date}
      AND status IN ('CREATING','UNKNOWN','AWAITING_PAYMENT') ORDER BY created_at DESC LIMIT 1`);
    if (fallback) return stamp(fallback.id);
    // 3 e 4. Cobrança aberta com QR válido, ou nova.
    return this.pickOrCreateCharge(tx, planId, row.state, { key, hash }, row, userId, now, 'PAY_NOW_REQUESTED');
  }

  /**
   * Reaproveita a cobrança aberta (QR com mais de 2 min, ou ainda sendo emitida) ou expira a antiga e cria outra.
   * O plano está travado pelo chamador, então a violação de `billing_charges_open_period_uq` não deveria ocorrer; se ocorrer, devolve a aberta.
   */
  private async pickOrCreateCharge(tx: AccountTx, planId: string, state: string, request: { key: string; hash: string } | null, row: PlanRow | null, userId: string, now: Date,
    eventType: 'CHECKOUT_STARTED' | 'PAY_NOW_REQUESTED'): Promise<Picked> {
    const open = await tx.execute<OpenCharge>(sql`SELECT id, kind, status, qr_payload, qr_expires_at, asaas_payment_id FROM billing_charges
      WHERE plan_id = ${planId} AND status IN ('CREATING','UNKNOWN','AWAITING_PAYMENT') ORDER BY created_at DESC`);
    const usable = open.find(charge => charge.status !== 'AWAITING_PAYMENT' || charge.kind === 'FALLBACK' || charge.kind === 'AUTOMATIC'
      || (charge.qr_payload === null && charge.asaas_payment_id !== null) // QR ainda não buscado: o getCharge tenta de novo
      || (charge.qr_expires_at !== null && new Date(charge.qr_expires_at).getTime() > now.getTime() + QR_MIN_VALIDITY_MS));
    if (usable) {
      if (request) await tx.execute(sql`UPDATE billing_charges SET request_key = ${request.key}, request_hash = ${request.hash}, updated_at = now() WHERE id = ${usable.id} AND request_key IS NULL`);
      if (eventType === 'PAY_NOW_REQUESTED') await planEvent(tx, planId, usable.id, eventType, 'USER', {}, userId);
      return { chargeId: usable.id, issue: false };
    }
    await tx.execute(sql`UPDATE billing_charges SET status = 'EXPIRED', version = version + 1, updated_at = now() WHERE plan_id = ${planId} AND status = 'AWAITING_PAYMENT'`);
    return this.newCharge(tx, planId, state, request, row, userId, now, eventType);
  }

  /** Cobrança nova (FIRST no plano PENDING, MANUAL nos demais) e, com o Pix Automático ligado, a autorização `CREATING` ligada a ela. */
  private async newCharge(tx: AccountTx, planId: string, state: string, request: { key: string; hash: string } | null, row: PlanRow | null, userId: string, now: Date,
    eventType: 'CHECKOUT_STARTED' | 'PAY_NOW_REQUESTED'): Promise<Picked> {
    const today = todayInSaoPaulo(now);
    const [plan] = await tx.execute<{ anchor_day: number | null; current_due_date: string | null }>(sql`SELECT anchor_day, current_due_date::text FROM company_plans WHERE id = ${planId}`);
    const pending = state === 'PENDING';
    const period: LocalDate = pending ? today : (row?.current_due_date ?? plan.current_due_date!);
    // O Asaas começa a debitar no vencimento seguinte ao que este pagamento cobre (Etapa 0, item 9).
    const startDate = pending ? nextDueAfter(anchorDayOf(today), today) : nextDueAfter(plan.anchor_day!, period);
    // Plano em débito automático só chega aqui em período em reserva (RN-14): o Pix é uma FALLBACK, sem autorização nova.
    const kind = pending ? 'FIRST' : row?.debit_mode === 'AUTOMATIC' ? 'FALLBACK' : 'MANUAL';
    const [charge] = await tx.execute<{ id: string }>(sql`INSERT INTO billing_charges (plan_id, period_due_date, kind, status, amount_cents, request_key, request_hash, requested_by_user_id)
      VALUES (${planId}, ${period}, ${kind}, 'CREATING', ${PLAN_PRICE_CENTS}, ${request?.key ?? null}, ${request?.hash ?? null}, ${userId})
      ON CONFLICT DO NOTHING RETURNING id`);
    if (!charge) {
      const [existing] = await tx.execute<{ id: string }>(sql`SELECT id FROM billing_charges WHERE plan_id = ${planId} AND period_due_date = ${period}
        AND status IN ('CREATING','UNKNOWN','AWAITING_PAYMENT') ORDER BY created_at DESC LIMIT 1`);
      if (!existing) throw new Error(`Cobrança não pôde ser criada no plano ${planId}`);
      return { chargeId: existing.id, issue: false };
    }
    if (this.config?.pixAutomaticEnabled && kind !== 'FALLBACK') {
      await tx.execute(sql`INSERT INTO billing_pix_authorizations (plan_id, charge_id, contract_id, status, start_date)
        VALUES (${planId}, ${charge.id}, ${charge.id.replaceAll('-', '')}, 'CREATING', ${startDate})`);
    }
    await planEvent(tx, planId, charge.id, eventType, 'USER', { periodDueDate: period }, userId);
    return { chargeId: charge.id, issue: true };
  }

  // ---------------------------------------------------------------------------------------------------------------- fases 2 e 3

  /** Fase 2 e 3 comuns: emite se a cobrança é nova, senão espera quem está emitindo; completa o QR; devolve a visão. */
  private async finish(picked: Picked, now: Date) {
    if (picked.issue) await this.issueCharge(picked.chargeId, now);
    else await this.awaitIssued(picked.chargeId);
    await this.ensureQr(picked.chargeId);
    return this.viewOf(picked.chargeId, now);
  }

  private async viewOf(chargeId: string, now: Date) {
    const view = await chargeViewFor(this.database.db, chargeId, now);
    if (!view) throw new NotFoundException('Cobrança não encontrada');
    return view;
  }

  /**
   * A cobrança CREATING é emitida por outra requisição (fora de transação). Para devolver o mesmo QR a quem a reaproveitou,
   * espera-se a emissão por consulta limitada (o intervalo e o teto são campos do serviço). Passado o teto, a resposta é PROCESSING.
   */
  private async awaitIssued(chargeId: string) {
    for (let waited = 0; waited < this.issueWaitMaxMs; waited += this.issueWaitStepMs) {
      const [row] = await this.database.db.execute<{ status: string }>(sql`SELECT status FROM billing_charges WHERE id = ${chargeId}`);
      if (!row || row.status !== 'CREATING') return;
      await sleep(this.issueWaitStepMs);
    }
  }

  /**
   * Fase 2 (sem transação aberta): cliente Asaas e QR. Só age sobre cobrança CREATING; UNKNOWN é do reconciliador (nunca recria).
   * Também usado pela 4.11 (FALLBACK na recusa de agendamento) e pela Etapa 5. Lança GatewayUnavailable se o Asaas recusa.
   */
  async issueCharge(chargeId: string, now: Date = new Date()): Promise<void> {
    this.enabled();
    const [ref] = await this.database.db.execute<{ plan_id: string }>(sql`SELECT plan_id FROM billing_charges WHERE id = ${chargeId}`);
    if (!ref) return;
    // Spec RLS 01 (E19): a consulta lê accounts e companies; chamado por rota, worker ou reconciliador, roda sempre no contexto de job do plano.
    await runAsPlanJob(this.database.db, ref.plan_id, () => this.issueInContext(chargeId, now));
  }

  private async issueInContext(chargeId: string, now: Date): Promise<void> {
    const { config, asaas } = this.enabled();
    const [row] = await this.database.db.execute<IssueRow>(sql`SELECT bc.id, bc.plan_id, bc.kind, bc.status, bc.period_due_date::text, coalesce(c.trade_name, cp.requested_trade_name) AS plan_name,
      cp.tax_id, cp.asaas_customer_id, u.email AS owner_email, pa.id AS auth_id, pa.contract_id, pa.start_date::text
      FROM billing_charges bc JOIN company_plans cp ON cp.id = bc.plan_id JOIN accounts a ON a.id = cp.account_id JOIN users u ON u.id = a.owner_user_id
      LEFT JOIN companies c ON c.id = cp.company_id LEFT JOIN billing_pix_authorizations pa ON pa.charge_id = bc.id
      WHERE bc.id = ${chargeId} ORDER BY pa.created_at DESC LIMIT 1`);
    if (!row || row.status !== 'CREATING') return;
    try {
      const customerId = await this.customerFor(row, asaas);
      if (config.pixAutomaticEnabled && row.auth_id) await this.issueJourney3(row, customerId, asaas, now);
      else await this.issueReserve(row, customerId, asaas, now);
    } catch (error) {
      await this.failIssue(row, error);
    }
  }

  private async customerFor(row: IssueRow, asaas: AsaasClient): Promise<string> {
    if (row.asaas_customer_id) return row.asaas_customer_id;
    const found = (await asaas.findCustomer(row.plan_id)).data[0]?.id
      ?? (await asaas.createCustomer({ name: row.plan_name ?? 'Cliente', cpfCnpj: row.tax_id!, email: row.owner_email, externalReference: row.plan_id })).id;
    // O vencedor da corrida grava primeiro; os demais usam o id gravado.
    await this.database.db.execute(sql`UPDATE company_plans SET asaas_customer_id = ${found}, updated_at = now() WHERE id = ${row.plan_id} AND asaas_customer_id IS NULL`);
    const [plan] = await this.database.db.execute<{ asaas_customer_id: string }>(sql`SELECT asaas_customer_id FROM company_plans WHERE id = ${row.plan_id}`);
    return plan.asaas_customer_id;
  }

  /** Jornada 3: autorização com QR imediato (o pagamento da mensalidade e o consentimento do débito automático no mesmo Pix). */
  private async issueJourney3(row: IssueRow, customerId: string, asaas: AsaasClient, now: Date) {
    const authorization = await asaas.createAuthorization({ customerId, contractId: row.contract_id!, startDate: row.start_date! });
    await this.settleJourney3(row.id, row.auth_id!, authorization, now);
  }

  /** Grava a autorização criada no Asaas e deixa a cobrança aguardando, com o QR imediato. Só age sobre cobrança CREATING ou UNKNOWN. */
  private async settleJourney3(chargeId: string, authorizationRowId: string, authorization: AsaasAuthorization, now: Date) {
    const qr = authorization.immediateQrCode ?? null;
    let expiresAt: Date | null = null;
    if (qr) {
      expiresAt = qrExpiryOf(qr.expirationDate);
      if (!expiresAt) {
        this.logger.error({ event: 'billing_qr_expiry_unparsed', chargeId });
        expiresAt = new Date(now.getTime() + IMMEDIATE_QR_FALLBACK_MS); // a Jornada 3 pede 3600 s no createAuthorization
      }
    }
    await this.database.db.transaction(async tx => {
      await tx.execute(sql`UPDATE billing_charges SET status = 'AWAITING_PAYMENT', asaas_authorization_id = ${authorization.id}, qr_payload = ${qr?.payload ?? null},
        qr_expires_at = ${expiresAt?.toISOString() ?? null}, asaas_payment_id = ${qr?.paymentId ?? null}, version = version + 1, updated_at = now()
        WHERE id = ${chargeId} AND status IN ('CREATING','UNKNOWN')`);
      await tx.execute(sql`UPDATE billing_pix_authorizations SET status = 'CREATED', asaas_authorization_id = ${authorization.id}, updated_at = now()
        WHERE id = ${authorizationRowId} AND status IN ('CREATING','UNKNOWN')`);
    });
    if (!qr) this.logger.warn({ event: 'billing_authorization_without_qr', chargeId });
  }

  /** Reconciliador: o Asaas já tinha a autorização de uma cobrança que ficou CREATING ou UNKNOWN. Adota, sem recriar nada. */
  async adoptAuthorization(chargeId: string, authorizationRowId: string, authorization: AsaasAuthorization, now: Date): Promise<void> {
    await this.settleJourney3(chargeId, authorizationRowId, authorization, now);
  }

  /** Reconciliador: o Asaas já tinha o pagamento de uma cobrança que ficou CREATING ou UNKNOWN. Adota, sem recriar, e busca o QR. */
  async adoptPayment(chargeId: string, paymentId: string): Promise<void> {
    await this.database.db.execute(sql`UPDATE billing_charges SET status = 'AWAITING_PAYMENT', asaas_payment_id = ${paymentId}, version = version + 1, updated_at = now()
      WHERE id = ${chargeId} AND status IN ('CREATING','UNKNOWN') AND asaas_payment_id IS NULL`);
    await this.ensureQr(chargeId);
  }

  /** Reserva (Pix comum): `BILLING_PIX_AUTOMATIC_ENABLED=false` ou cobrança FALLBACK. */
  private async issueReserve(row: IssueRow, customerId: string, asaas: AsaasClient, now: Date) {
    const today = todayInSaoPaulo(now);
    // O Asaas não aceita vencimento no passado: o período creditado continua o da cobrança.
    const payment = await asaas.createPayment({ customer: customerId, dueDate: row.period_due_date > today ? row.period_due_date : today, externalReference: row.id });
    await this.database.db.execute(sql`UPDATE billing_charges SET status = 'AWAITING_PAYMENT', asaas_payment_id = ${payment.id}, version = version + 1, updated_at = now()
      WHERE id = ${row.id} AND status IN ('CREATING','UNKNOWN')`);
    try {
      await this.storeQr(row.id, await this.fetchQr(payment.id, true));
    } catch {
      // Sem QR a cobrança fica AWAITING_PAYMENT e GET /billing/charges/:id tenta de novo.
      this.logger.warn({ event: 'billing_qr_pending', chargeId: row.id });
    }
  }

  /** T5: logo depois do createPayment o pixQrCode pode dar 400; uma repetição após `qrRetryDelayMs` resolve. */
  private async fetchQr(paymentId: string, repeatOnRejected: boolean) {
    const asaas = this.enabled().asaas;
    try {
      return await asaas.pixQrCode(paymentId);
    } catch (error) {
      if (!repeatOnRejected || !(error instanceof AsaasRejected)) throw error;
      await sleep(this.qrRetryDelayMs);
      return asaas.pixQrCode(paymentId);
    }
  }

  private async storeQr(chargeId: string, qr: { payload: string; expirationDate: string }) {
    const expiresAt = qrExpiryOf(qr.expirationDate);
    if (!expiresAt) this.logger.error({ event: 'billing_qr_expiry_unparsed', chargeId });
    await this.database.db.execute(sql`UPDATE billing_charges SET qr_payload = ${qr.payload}, qr_expires_at = ${expiresAt?.toISOString() ?? null}, version = version + 1, updated_at = now()
      WHERE id = ${chargeId} AND qr_payload IS NULL`);
  }

  /** Cobrança aguardando, com pagamento no Asaas mas sem QR gravado (AUTOMATIC recusada, FALLBACK ou pixQrCode que falhou): busca o QR. */
  private async ensureQr(chargeId: string) {
    const [row] = await this.database.db.execute<{ status: string; qr_payload: string | null; asaas_payment_id: string | null }>(sql`SELECT status, qr_payload, asaas_payment_id
      FROM billing_charges WHERE id = ${chargeId}`);
    if (!row || row.status !== 'AWAITING_PAYMENT' || row.qr_payload || !row.asaas_payment_id) return;
    try {
      await this.storeQr(chargeId, await this.fetchQr(row.asaas_payment_id, false));
    } catch {
      this.logger.warn({ event: 'billing_qr_retry_failed', chargeId });
    }
  }

  /** AsaasRejected: FAILED e 503. AsaasUncertain: UNKNOWN (o recurso pode existir no Asaas; o reconciliador consulta antes de recriar). Outro erro sobe. */
  private async failIssue(row: IssueRow, error: unknown) {
    if (error instanceof AsaasRejected) {
      this.logger.warn({ event: 'billing_gateway_rejected', chargeId: row.id, status: error.status, codes: error.codes });
      await this.database.db.transaction(async tx => {
        await tx.execute(sql`UPDATE billing_charges SET status = 'FAILED', last_error = ${error.codes.join(',').slice(0, 200) || `http_${error.status}`}, version = version + 1, updated_at = now()
          WHERE id = ${row.id} AND status IN ('CREATING','UNKNOWN')`);
        await tx.execute(sql`UPDATE billing_pix_authorizations SET status = 'REFUSED', ended_at = now(), updated_at = now() WHERE charge_id = ${row.id} AND status IN ('CREATING','UNKNOWN')`);
        // Reserva recusada: o período segue como Pix manual e ninguém está olhando a tela (agenda, webhook, efeito). O sistema não recria sozinho.
        if (row.kind === 'FALLBACK') {
          await raiseBillingAlert(tx, this.emails, this.enabled().config.alertEmail, 'billing_fallback_failed', { planId: row.plan_id, chargeId: row.id }, `fallback:${row.id}`);
        }
      });
      throw new GatewayUnavailableException();
    }
    if (error instanceof AsaasUncertain) {
      this.logger.warn({ event: 'billing_gateway_uncertain', chargeId: row.id });
      await this.database.db.transaction(async tx => {
        await tx.execute(sql`UPDATE billing_charges SET status = 'UNKNOWN', version = version + 1, updated_at = now() WHERE id = ${row.id} AND status = 'CREATING'`);
        await tx.execute(sql`UPDATE billing_pix_authorizations SET status = 'UNKNOWN', updated_at = now() WHERE charge_id = ${row.id} AND status = 'CREATING'`);
      });
      return;
    }
    throw error;
  }

  /** GET /billing/charges/:id (Spec 9): só o titular do plano. Cobrança aguardando sem QR tenta de novo, sem bloquear a resposta. */
  async getCharge(userId: string, chargeId: string, now: Date) {
    this.enabled();
    const [row] = await this.database.db.execute<{ id: string }>(sql`SELECT bc.id FROM billing_charges bc JOIN company_plans cp ON cp.id = bc.plan_id
      JOIN accounts a ON a.id = cp.account_id WHERE bc.id = ${chargeId} AND a.owner_user_id = ${userId}`);
    if (!row) throw new NotFoundException('Cobrança não encontrada');
    await this.ensureQr(chargeId);
    return this.viewOf(chargeId, now);
  }
}
