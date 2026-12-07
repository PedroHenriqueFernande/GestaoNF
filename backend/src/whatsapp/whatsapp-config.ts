export type WhatsAppProvider = 'OFF' | 'META' | 'WAHA';
export type WhatsAppEnvironment = 'DEVELOPMENT' | 'PRODUCTION';

type Env = Record<string, string | undefined>;

export type MetaWhatsAppConfig = {
  provider: 'META';
  environment: WhatsAppEnvironment;
  appId: string;
  messagingAccountId: string;
  phoneNumberId: string;
  displayPhoneNumber: string;
  businessPortfolioId: string | null;
  whatsappAccountId: string | null;
  graphApiVersion: string;
};

export type WahaWhatsAppConfig = {
  provider: 'WAHA';
  environment: WhatsAppEnvironment;
  baseUrl: string;
  session: string;
  accountId: string;
  displayPhoneNumber: string;
  apiKey: string;
  webhookSecret: string;
};

export type WhatsAppConfig = { provider: 'OFF'; environment: WhatsAppEnvironment } | MetaWhatsAppConfig | WahaWhatsAppConfig;

/** Erro de configuração com mensagem própria para operação: cita só nomes de variáveis, nunca valores. */
export class WhatsAppConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WhatsAppConfigError';
  }
}

export function parseWhatsAppProvider(raw: string | undefined) {
  const value = raw?.trim() || 'OFF';
  if (value === 'OFF' || value === 'META' || value === 'WAHA') return value;
  throw new Error('WHATSAPP_PROVIDER inválido');
}

export const whatsappEnvironment = (env: Env = process.env): WhatsAppEnvironment => env.NODE_ENV === 'production' ? 'PRODUCTION' : 'DEVELOPMENT';

const clean = (env: Env, name: string) => env[name]?.trim() || '';

function required(env: Env, names: string[]) {
  const missing = names.filter((name) => !clean(env, name));
  if (missing.length) throw new WhatsAppConfigError(`Configuração do WhatsApp incompleta: defina ${missing.join(', ')}`);
}

/** Lê e valida a configuração do provedor Meta (variáveis legadas `META_*`). */
export function readMetaConfig(env: Env = process.env): MetaWhatsAppConfig {
  // O interruptor legado precisa continuar ligado para a Meta operar.
  if (env.META_WHATSAPP_ENABLED !== 'true') throw new WhatsAppConfigError('Configuração do WhatsApp incompleta: META_WHATSAPP_ENABLED deve ser true com WHATSAPP_PROVIDER=META');
  required(env, ['META_APP_ID', 'META_WABA_ID', 'META_PHONE_NUMBER_ID', 'META_DISPLAY_PHONE_NUMBER']);
  const displayPhoneNumber = clean(env, 'META_DISPLAY_PHONE_NUMBER').replace(/\D/g, '');
  if (!displayPhoneNumber) throw new WhatsAppConfigError('Configuração do WhatsApp inválida: META_DISPLAY_PHONE_NUMBER sem dígitos');
  return {
    provider: 'META', environment: whatsappEnvironment(env),
    appId: clean(env, 'META_APP_ID'), messagingAccountId: clean(env, 'META_WABA_ID'), phoneNumberId: clean(env, 'META_PHONE_NUMBER_ID'),
    displayPhoneNumber, businessPortfolioId: clean(env, 'META_BUSINESS_PORTFOLIO_ID') || null,
    whatsappAccountId: clean(env, 'META_WHATSAPP_ACCOUNT_ID') || null, graphApiVersion: clean(env, 'META_GRAPH_API_VERSION') || 'v26.0',
  };
}

/** Lê e valida a configuração do WAHA. Segredos ficam só no objeto devolvido ao servidor. */
export function readWahaConfig(env: Env = process.env): WahaWhatsAppConfig {
  required(env, ['NERO_WAHA_BASE_URL', 'NERO_WAHA_SESSION', 'NERO_WAHA_ACCOUNT_ID', 'NERO_WAHA_DISPLAY_PHONE_NUMBER', 'NERO_WAHA_API_KEY', 'NERO_WAHA_WEBHOOK_SECRET']);
  let baseUrl: URL;
  try { baseUrl = new URL(clean(env, 'NERO_WAHA_BASE_URL')); } catch { throw new WhatsAppConfigError('Configuração do WhatsApp inválida: NERO_WAHA_BASE_URL não é uma URL'); }
  if (!['http:', 'https:'].includes(baseUrl.protocol) || baseUrl.username || baseUrl.password || baseUrl.search || baseUrl.hash) {
    throw new WhatsAppConfigError('Configuração do WhatsApp inválida: NERO_WAHA_BASE_URL deve ser http(s) sem credenciais, consulta ou fragmento');
  }
  const displayPhoneNumber = clean(env, 'NERO_WAHA_DISPLAY_PHONE_NUMBER').replace(/\D/g, '');
  if (!displayPhoneNumber) throw new WhatsAppConfigError('Configuração do WhatsApp inválida: NERO_WAHA_DISPLAY_PHONE_NUMBER sem dígitos');
  return {
    provider: 'WAHA', environment: whatsappEnvironment(env), baseUrl: baseUrl.origin + baseUrl.pathname.replace(/\/+$/, ''),
    session: clean(env, 'NERO_WAHA_SESSION'), accountId: clean(env, 'NERO_WAHA_ACCOUNT_ID'), displayPhoneNumber,
    apiKey: clean(env, 'NERO_WAHA_API_KEY'), webhookSecret: clean(env, 'NERO_WAHA_WEBHOOK_SECRET'),
  };
}

/**
 * Leitor único da seleção efetiva, igual em API e worker (depois do dotenv).
 * `OFF`/ausente não lê credencial de nenhum provedor. Provedor escolhido e incompleto falha.
 */
export function readWhatsAppConfig(env: Env = process.env): WhatsAppConfig {
  let provider: WhatsAppProvider;
  try { provider = parseWhatsAppProvider(env.WHATSAPP_PROVIDER); } catch (error) { throw new WhatsAppConfigError((error as Error).message); }
  if (provider === 'META') return readMetaConfig(env);
  if (provider === 'WAHA') return readWahaConfig(env);
  return { provider: 'OFF', environment: whatsappEnvironment(env) };
}
