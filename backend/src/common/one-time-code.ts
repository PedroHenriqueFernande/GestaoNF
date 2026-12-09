import { createHmac, hkdfSync, randomInt, timingSafeEqual } from 'node:crypto';

/** Spec Endurecimento E5.2: o código vale 15 minutos. */
export const SIGNUP_CODE_TTL_MS = 15 * 60_000;
/** Spec Endurecimento E5.2: no máximo 5 tentativas por código; a 6ª é recusada mesmo com o código certo. */
export const SIGNUP_CODE_MAX_ATTEMPTS = 5;

/** Chave do HMAC, derivada de JWT_SECRET por HKDF-SHA256 (sal vazio). Trocar o `info` invalida todos os códigos pendentes. */
function signupCodeKey(): Buffer {
  const secret = process.env.JWT_SECRET;
  if (!secret || secret.length < 32) throw new Error('JWT_SECRET deve ter pelo menos 32 caracteres');
  return Buffer.from(hkdfSync('sha256', secret, '', 'gestaonf/signup-code/v1', 32));
}

/** Código de 6 dígitos, uniforme entre 000000 e 999999. */
export function generateSignupCode(): string {
  return String(randomInt(0, 1_000_000)).padStart(6, '0');
}

/** O que vai para `signup_requests.code_hash`. O id e a versão no texto amarram o código a uma pendência e a um envio. */
export function hashSignupCode(signupId: string, codeVersion: number, code: string): string {
  return createHmac('sha256', signupCodeKey()).update(`${signupId}:${codeVersion}:${code}`).digest('hex');
}

/** Comparação em tempo constante. Hash guardado malformado nunca confere. */
export function signupCodeMatches(storedHash: string, signupId: string, codeVersion: number, code: string): boolean {
  const expected = Buffer.from(hashSignupCode(signupId, codeVersion, code), 'hex');
  const stored = Buffer.from(storedHash, 'hex');
  return stored.length === expected.length && timingSafeEqual(stored, expected);
}
