import { randomUUID } from 'node:crypto';
import { AsaasClient, AsaasRejected, normalizePayment, type AsaasAuthorization, type AsaasInstruction, type AsaasPayment } from '../../src/billing/asaas.client.js';

type Method = 'createCustomer' | 'createAuthorization' | 'createPayment' | 'pixQrCode' | 'deletePayment' | 'refundPayment' | 'cancelAuthorization' | 'requestRetry';

/** "AAAA-MM-DD HH:mm:ss" na hora de SP, sem fuso: o formato real do expirationDate do pixQrCode (Etapa 0). */
const asaasLocalDateTime = (date: Date) => date.toLocaleString('sv-SE', { timeZone: 'America/Sao_Paulo' });

/** Asaas em memória para os testes (Spec 17). Não faz HTTP. Os campos de correlação seguem o adendo da Etapa 0. */
export class FakeAsaas extends AsaasClient {
  readonly payments = new Map<string, AsaasPayment>();
  readonly authorizations = new Map<string, AsaasAuthorization>();
  readonly customers = new Map<string, { id: string; externalReference: string }>();
  readonly instructions = new Map<string, AsaasInstruction>();
  /** Configurações devolvidas por GET /webhooks (padrão: uma fila saudável). */
  webhookConfigs: Array<Record<string, unknown>> = [{ id: 'wh_1', enabled: true, interrupted: false }];
  readonly calls: Partial<Record<Method, number>> = {};
  private readonly failures = new Map<Method, Error>();
  private sequence = 0;

  constructor() { super({ apiKey: 'fake', baseUrl: 'https://api-sandbox.asaas.com/v3' }, () => { throw new Error('FakeAsaas não faz HTTP'); }); }

  /** A próxima chamada de `method` lança `error` (AsaasUncertain ou AsaasRejected). */
  failNext(method: Method, error: Error) { this.failures.set(method, error); }
  private enter(method: Method) {
    this.calls[method] = (this.calls[method] ?? 0) + 1;
    const error = this.failures.get(method);
    if (error) { this.failures.delete(method); throw error; }
  }
  private next(prefix: string) { this.sequence += 1; return `${prefix}_${this.sequence}`; }

  /** Id do pagamento imediato criado junto com a autorização da Jornada 3. */
  immediatePaymentId(contractId: string) { return `pay_imm_${contractId}`; }

  /** Registra uma instrução do débito automático e devolve o corpo do webhook correspondente (`event` sem o prefixo, ex.: 'REFUSED'). */
  instruction(input: { id: string; paymentId: string; status: string; dueDate: string; purpose?: string; retryAttempt?: number }, event: string) {
    this.instructions.set(input.id, { id: input.id, status: input.status, purpose: input.purpose ?? 'SCHEDULE', paymentId: input.paymentId, dueDate: input.dueDate, retryAttempt: input.retryAttempt ?? 0 });
    return { id: `evt_${randomUUID()}`, event: `PIX_AUTOMATIC_RECURRING_PAYMENT_INSTRUCTION_${event}`, paymentInstruction: { id: input.id } };
  }

  /** Muda o estado da autorização e devolve o corpo do webhook (`event` sem o prefixo, ex.: 'ACTIVATED'). */
  authorizationEvent(authorizationId: string, status: string, event: string, cancellationReason?: string) {
    const authorization = this.authorizations.get(authorizationId);
    if (!authorization) throw new Error(`Autorização inexistente no falso: ${authorizationId}`);
    this.authorizations.set(authorizationId, { ...authorization, status, cancellationReason: cancellationReason ?? null });
    return { id: `evt_${randomUUID()}`, event: `PIX_AUTOMATIC_RECURRING_AUTHORIZATION_${event}`, pixAutomaticRecurringAuthorization: { id: authorizationId } };
  }

  /** Estado do pagamento e corpo do webhook (`event` completo, ex.: 'PAYMENT_REFUNDED'). */
  paymentEvent(paymentId: string, status: string, event: string) {
    const payment = this.payments.get(paymentId);
    if (!payment) throw new Error(`Pagamento inexistente no falso: ${paymentId}`);
    this.payments.set(paymentId, { ...payment, status });
    return { id: `evt_${randomUUID()}`, event, payment: { id: paymentId } };
  }

  /** Recebe o pagamento (data AAAA-MM-DD) e devolve o corpo do webhook PAYMENT_RECEIVED correspondente. */
  pay(paymentId: string, paymentDate: string) {
    const payment = this.payments.get(paymentId);
    if (!payment) throw new Error(`Pagamento inexistente no falso: ${paymentId}`);
    this.payments.set(paymentId, { ...payment, status: 'RECEIVED', paymentDate, clientPaymentDate: paymentDate });
    return { id: `evt_${randomUUID()}`, event: 'PAYMENT_RECEIVED', payment: { id: paymentId } };
  }

  /** Segundo pagamento recebido do mesmo cliente e da mesma referência (duplicidade, RN-27). Devolve o corpo do webhook. */
  extraPayment(sourcePaymentId: string, paymentDate: string) {
    const source = this.payments.get(sourcePaymentId);
    if (!source) throw new Error(`Pagamento inexistente no falso: ${sourcePaymentId}`);
    const id = this.next('pay_extra');
    this.payments.set(id, { ...source, id, status: 'RECEIVED', paymentDate, clientPaymentDate: paymentDate, externalReference: source.externalReference ?? null });
    return { id: `evt_${randomUUID()}`, event: 'PAYMENT_RECEIVED', payment: { id } };
  }

  override async findCustomer(externalReference: string) { return { data: [...this.customers.values()].filter(c => c.externalReference === externalReference).map(c => ({ id: c.id })) }; }
  override async createCustomer(input: { name: string; cpfCnpj: string; email: string; externalReference: string }) {
    this.enter('createCustomer');
    const id = this.next('cus');
    this.customers.set(id, { id, externalReference: input.externalReference });
    return { id };
  }
  override async createAuthorization(input: { customerId: string; contractId: string; startDate: string }) {
    this.enter('createAuthorization');
    const id = this.next('auth');
    const paymentId = this.immediatePaymentId(input.contractId);
    const expirationDate = asaasLocalDateTime(new Date(Date.now() + 3_600_000)); // mesmo formato do pixQrCode (T4)
    this.payments.set(paymentId, { id: paymentId, status: 'PENDING', value: 249, customer: input.customerId, dueDate: input.startDate, externalReference: null, pixAutomaticAuthorizationId: id });
    const authorization: AsaasAuthorization = { id, status: 'CREATED', contractId: input.contractId, customerId: input.customerId,
      immediateQrCode: { payload: `PIX-${input.contractId}`, expirationDate, paymentId } };
    this.authorizations.set(id, authorization);
    return authorization;
  }
  override async getAuthorization(id: string) { const a = this.authorizations.get(id); if (!a) throw new AsaasRejected(404, ['not_found']); return a; }
  override async listAuthorizations(customerId: string) { return { data: [...this.authorizations.values()].filter(a => a.customerId === customerId) }; }
  override async cancelAuthorization(id: string) { this.enter('cancelAuthorization'); const a = await this.getAuthorization(id); this.authorizations.set(id, { ...a, status: 'CANCELLED' }); return {}; }
  override async createPayment(input: { customer: string; dueDate: string; externalReference: string; pixAutomaticAuthorizationId?: string }) {
    this.enter('createPayment');
    const id = this.next('pay');
    const payment: AsaasPayment = { id, status: 'PENDING', value: 249, customer: input.customer, dueDate: input.dueDate, externalReference: input.externalReference,
      pixAutomaticAuthorizationId: input.pixAutomaticAuthorizationId ?? null };
    this.payments.set(id, payment);
    return payment;
  }
  override async getPayment(id: string) { const p = this.payments.get(id); if (!p) throw new AsaasRejected(404, ['not_found']); return normalizePayment(p); }
  override async findPayments(externalReference: string) { return { data: [...this.payments.values()].filter(p => p.externalReference === externalReference && !p.deleted).map(normalizePayment) }; }
  override async pixQrCode(paymentId: string) { this.enter('pixQrCode'); await this.getPayment(paymentId); return { payload: `PIX-${paymentId}`, expirationDate: asaasLocalDateTime(new Date(Date.now() + 365 * 86_400_000)) }; }
  /** Fiel ao Asaas: mantém o status, marca deleted:true, é idempotente (200) e recusa pagamento recebido. */
  override async deletePayment(id: string) {
    this.enter('deletePayment');
    const p = this.payments.get(id);
    if (!p) throw new AsaasRejected(404, ['not_found']);
    if (['RECEIVED', 'CONFIRMED', 'RECEIVED_IN_CASH'].includes(p.status)) throw new AsaasRejected(400, ['invalid_action']);
    this.payments.set(id, { ...p, deleted: true });
    return { deleted: true };
  }
  override async refundPayment(id: string) { this.enter('refundPayment'); const p = await this.getPayment(id); this.payments.set(id, { ...p, status: 'REFUND_REQUESTED' }); return {}; }
  override async findInstructions(paymentId: string) { return { data: [...this.instructions.values()].filter(i => i.paymentId === paymentId) }; }
  override async getInstruction(id: string) { const i = this.instructions.get(id); if (!i) throw new AsaasRejected(404, ['not_found']); return i; }
  override async requestRetry() { this.enter('requestRetry'); return {}; }
  override async webhooks() { return { data: this.webhookConfigs }; }
}
