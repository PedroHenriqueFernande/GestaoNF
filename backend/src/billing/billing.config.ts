import { z } from 'zod';

/** RN-01: valor do plano, só no servidor. Também conferido pelo CHECK billing_charges_amount_chk. */
export const PLAN_PRICE_CENTS = 24900;
export const ASAAS_URLS = ['https://api-sandbox.asaas.com/v3', 'https://api.asaas.com/v3'] as const;

const schema = z.object({
  apiKey: z.string().min(1),
  webhookToken: z.string().min(32),
  baseUrl: z.enum(ASAAS_URLS),
  alertEmail: z.email(),
  pixAutomaticEnabled: z.boolean(),
});
export type BillingConfig = z.output<typeof schema>;
const NAMES: Record<keyof BillingConfig, string> = { apiKey: 'ASAAS_API_KEY', webhookToken: 'ASAAS_WEBHOOK_TOKEN', baseUrl: 'ASAAS_BASE_URL', alertEmail: 'BILLING_ALERT_EMAIL', pixAutomaticEnabled: 'BILLING_PIX_AUTOMATIC_ENABLED' };

function flag(env: NodeJS.ProcessEnv, name: string, fallback: boolean) {
  const value = env[name];
  if (value === undefined || value === '') return fallback;
  if (value !== 'true' && value !== 'false') throw new Error(`${name} deve ser true ou false`);
  return value === 'true';
}

/** Spec 16 (E18): única leitura da flag. Desligada (padrão), não há checkout nem jobs e o cadastro de empresa cria plano de pré-cobrança. */
export const billingEnabled = (env: NodeJS.ProcessEnv = process.env) => flag(env, 'BILLING_ENABLED', false);

/** Spec 16 item 2 (E18): motivo do plano Liberado criado com a cobrança desligada; o Passo 2b da 8.4 converte por este texto. */
export const PRE_BILLING_REASON = 'Cadastro antes da ativação da cobrança';

/** Spec 8 e 13: null com BILLING_ENABLED desligado; ligado, falha fechado no boot, citando só os nomes das variáveis. */
export function readBillingConfig(env: NodeJS.ProcessEnv = process.env): BillingConfig | null {
  if (!billingEnabled(env)) return null;
  const result = schema.safeParse({ apiKey: env.ASAAS_API_KEY, webhookToken: env.ASAAS_WEBHOOK_TOKEN, baseUrl: env.ASAAS_BASE_URL,
    alertEmail: env.BILLING_ALERT_EMAIL, pixAutomaticEnabled: flag(env, 'BILLING_PIX_AUTOMATIC_ENABLED', true) });
  if (!result.success) throw new Error(`Configuração de cobrança inválida. Confira: ${[...new Set(result.error.issues.map(issue => NAMES[issue.path[0] as keyof BillingConfig]))].join(', ')}.`);
  return result.data;
}

/** O webhook aceita eventos com o billing desligado (eles esperam na inbox); só exige o token. */
export function readWebhookToken(env: NodeJS.ProcessEnv = process.env): string | null {
  const token = env.ASAAS_WEBHOOK_TOKEN;
  if (!token) return null;
  if (token.length < 32) throw new Error('Configuração de cobrança inválida. Confira: ASAAS_WEBHOOK_TOKEN.');
  return token;
}
