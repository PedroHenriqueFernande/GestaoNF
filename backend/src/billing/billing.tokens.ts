/** Tokens de injeção do módulo de cobrança. Ficam à parte para os serviços não importarem o módulo que os declara (ciclo de import quebraria o @Inject). */
export const BILLING_CONFIG = Symbol('BILLING_CONFIG');
export const ASAAS_CLIENT = Symbol('ASAAS_CLIENT');
