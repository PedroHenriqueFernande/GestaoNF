/** Fronteira HTTP com o Asaas (Spec 8). Timeout de 30 s; repete só leituras e cancelamentos em 429, 5xx e rede; criação incerta vira AsaasUncertain. */
import type { BillingConfig } from './billing.config.js';

export class AsaasRejected extends Error {
  constructor(readonly status: number, readonly codes: string[]) { super(`Asaas recusou (${status}): ${codes.join(', ') || 'sem código'}`); }
}
/** Timeout, rede ou 5xx depois das tentativas numa criação: o recurso pode existir. Consultar antes de recriar (Spec 14). */
export class AsaasUncertain extends Error {}

export type WebhookResourceType = 'PAYMENT' | 'AUTHORIZATION' | 'INSTRUCTION' | 'OTHER';
type Fetch = typeof fetch;
type Sleep = (ms: number) => Promise<void>;
const sleep: Sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const PIX_VALUE = 249.0;

export type AsaasPayment = { id: string; status: string; value: number; customer: string; dueDate: string; paymentDate?: string | null; deleted?: boolean; clientPaymentDate?: string | null;
  externalReference?: string | null; pixAutomaticAuthorizationId?: string | null; [field: string]: unknown };
/** O Asaas não tem status DELETED: o pagamento excluído mantém o status e ganha `deleted: true` (sandbox, 12/12). O sistema usa 'DELETED' como status normalizado. */
export const normalizePayment = (p: AsaasPayment): AsaasPayment => (p.deleted === true ? { ...p, status: 'DELETED' } : p);
export type AsaasAuthorization = { id: string; status: string; contractId: string; customerId: string; cancellationReason?: string | null;
  immediateQrCode?: { payload: string; expirationDate: string; paymentId?: string } | null; [field: string]: unknown };

export type AsaasInstruction = { id: string; status: string; purpose: string; paymentId: string; dueDate: string; retryAttempt?: number; refusalReason?: string | null; [field: string]: unknown };

export class AsaasClient {
  constructor(private readonly config: Pick<BillingConfig, 'apiKey' | 'baseUrl'>, private readonly fetchImpl: Fetch = fetch, private readonly wait: Sleep = sleep) {}

  private async call<T>(method: string, path: string, body: unknown, repeatable: boolean): Promise<T> {
    for (let attempt = 1; ; attempt += 1) {
      let response: Response;
      try {
        response = await this.fetchImpl(`${this.config.baseUrl}${path}`, { method, headers: { access_token: this.config.apiKey, 'content-type': 'application/json', 'user-agent': 'GestaoNF' },
          body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(30_000) });
      } catch {
        if (!repeatable) throw new AsaasUncertain(`Sem resposta do Asaas em ${method} ${path.split('?')[0]}`);
        if (attempt >= 3) throw new AsaasUncertain(`Sem resposta do Asaas em ${method} ${path.split('?')[0]}`);
        await this.wait(this.backoff(attempt)); continue;
      }
      if (response.ok) return (await response.json().catch(() => ({}))) as T;
      const retryable = response.status === 429 || response.status >= 500;
      if (retryable && repeatable && attempt < 3) {
        const reset = Number(response.headers.get('RateLimit-Reset'));
        await this.wait(response.status === 429 && reset > 0 ? reset * 1000 : this.backoff(attempt)); continue;
      }
      if (retryable) throw new AsaasUncertain(`Asaas indisponível (${response.status}) em ${method} ${path.split('?')[0]}`);
      const payload = await response.json().catch(() => ({})) as { errors?: Array<{ code?: string }> };
      throw new AsaasRejected(response.status, (payload.errors ?? []).map(error => error.code ?? '').filter(Boolean));
    }
  }
  private backoff(attempt: number) { return 2 ** attempt * 500 + Math.floor(Math.random() * 250); }

  // Cliente (um por plano; cpfCnpj de 11 ou 14 dígitos: decisão do Pedro sobre PF)
  findCustomer(externalReference: string) { return this.call<{ data: Array<{ id: string }> }>('GET', `/customers?externalReference=${encodeURIComponent(externalReference)}`, undefined, true); }
  async createCustomer(input: { name: string; cpfCnpj: string; email: string; externalReference: string }) {
    if (!/^(?:\d{11}|[A-Z0-9]{12}\d{2})$/.test(input.cpfCnpj)) throw new AsaasRejected(400, ['invalid_cpfCnpj']);
    return this.call<{ id: string }>('POST', '/customers', { ...input, notificationDisabled: true }, false);
  }
  // Jornada 3 (Spec 8; nomes dos campos confirmados na Etapa 0)
  createAuthorization(input: { customerId: string; contractId: string; startDate: string }) {
    return this.call<AsaasAuthorization>('POST', '/pix/automatic/authorizations', { customerId: input.customerId, frequency: 'MONTHLY', contractId: input.contractId,
      startDate: input.startDate, value: PIX_VALUE, description: 'GestãoNF · mensalidade',
      immediateQrCode: { originalValue: PIX_VALUE, expirationSeconds: 3600, description: 'GestãoNF · mensalidade' },
      retryPolicy: 'ALLOW_THREE_IN_SEVEN_DAYS', paymentCreationMode: 'MANUAL' }, false);
  }
  getAuthorization(id: string) { return this.call<AsaasAuthorization>('GET', `/pix/automatic/authorizations/${encodeURIComponent(id)}`, undefined, true); }
  listAuthorizations(customerId: string) { return this.call<{ data: AsaasAuthorization[] }>('GET', `/pix/automatic/authorizations?customerId=${encodeURIComponent(customerId)}`, undefined, true); }
  cancelAuthorization(id: string) { return this.call<unknown>('DELETE', `/pix/automatic/authorizations/${encodeURIComponent(id)}`, undefined, true); }
  // Cobranças: instrução (com autorização) ou reserva/FALLBACK (sem)
  createPayment(input: { customer: string; dueDate: string; externalReference: string; pixAutomaticAuthorizationId?: string }) {
    return this.call<AsaasPayment>('POST', '/payments', { ...input, billingType: 'PIX', value: PIX_VALUE }, false);
  }
  getPayment(id: string) { return this.call<AsaasPayment>('GET', `/payments/${encodeURIComponent(id)}`, undefined, true).then(normalizePayment); }
  findPayments(externalReference: string) { return this.call<{ data: AsaasPayment[] }>('GET', `/payments?externalReference=${encodeURIComponent(externalReference)}`, undefined, true).then(result => ({ data: result.data.map(normalizePayment) })); }
  pixQrCode(paymentId: string) { return this.call<{ payload: string; expirationDate: string }>('GET', `/payments/${encodeURIComponent(paymentId)}/pixQrCode`, undefined, true); }
  deletePayment(id: string) { return this.call<unknown>('DELETE', `/payments/${encodeURIComponent(id)}`, undefined, true); }
  refundPayment(id: string) { return this.call<unknown>('POST', `/payments/${encodeURIComponent(id)}/refund`, {}, false); }
  // Instruções e reintentos
  findInstructions(paymentId: string) { return this.call<{ data: AsaasInstruction[] }>('GET', `/pix/automatic/paymentInstructions?paymentId=${encodeURIComponent(paymentId)}`, undefined, true); }
  getInstruction(id: string) { return this.call<AsaasInstruction>('GET', `/pix/automatic/paymentInstructions/${encodeURIComponent(id)}`, undefined, true); }
  requestRetry(instructionId: string, dueDate: string) { return this.call<unknown>('POST', `/pix/automatic/paymentInstructions/${encodeURIComponent(instructionId)}/retries`, { dueDate }, false); }
  webhooks() { return this.call<{ data: Array<Record<string, unknown>> }>('GET', '/webhooks', undefined, true); }
}

/**
 * Fila de webhook parada (Spec 15, item 6): o Asaas marca `interrupted` na configuração quando penaliza a fila (15 falhas) e a desliga com `enabled: false`.
 * Os nomes de campo seguem a documentação do Asaas; a Etapa 0, item 7, ainda deve confirmá-los no sandbox. Fica só aqui, como os demais nomes.
 */
export const webhookQueuePaused = (configs: ReadonlyArray<Record<string, unknown>>): boolean => configs.some(config => config.interrupted === true || config.enabled === false);

/**
 * Nomes dos campos do corpo do webhook que carregam o id do recurso (Spec 8 e Etapa 0, item 7). Os nomes de campo do Asaas vivem só neste arquivo:
 * ajuste aqui se o adendo da Etapa 0 mostrar outros.
 */
const AUTHORIZATION_BODY_KEYS = ['pixAutomaticRecurringAuthorization', 'pixAutomaticAuthorization', 'authorization'];
const INSTRUCTION_BODY_KEYS = ['pixAutomaticRecurringPaymentInstruction', 'paymentInstruction', 'instruction'];

const idIn = (body: Record<string, unknown>, keys: readonly string[]): string | null => {
  for (const key of keys) {
    const value = body[key];
    if (typeof value === 'object' && value !== null && typeof (value as { id?: unknown }).id === 'string') return (value as { id: string }).id;
  }
  return null;
};

export function webhookResourceOf(event: string, body: Record<string, unknown>): { type: WebhookResourceType; resourceId: string | null } {
  if (event.startsWith('PAYMENT_')) {
    const payment = body.payment;
    return { type: 'PAYMENT', resourceId: typeof payment === 'object' && payment !== null && typeof (payment as { id?: unknown }).id === 'string' ? (payment as { id: string }).id : null };
  }
  if (event.startsWith('PIX_AUTOMATIC_RECURRING_AUTHORIZATION_')) return { type: 'AUTHORIZATION', resourceId: idIn(body, AUTHORIZATION_BODY_KEYS) };
  if (event.startsWith('PIX_AUTOMATIC_RECURRING_PAYMENT_INSTRUCTION_')) return { type: 'INSTRUCTION', resourceId: idIn(body, INSTRUCTION_BODY_KEYS) };
  return { type: 'OTHER', resourceId: null };
}
