import { createHmac, hkdfSync, timingSafeEqual } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { generateSignupCode, hashSignupCode, SIGNUP_CODE_MAX_ATTEMPTS, SIGNUP_CODE_TTL_MS, signupCodeMatches } from '../src/common/one-time-code.js';

// Espião transparente: a comparação do código precisa passar por timingSafeEqual (e não por === ou Buffer.equals).
vi.mock('node:crypto', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:crypto')>();
  return { ...actual, timingSafeEqual: vi.fn(actual.timingSafeEqual) };
});

const SECRET = 'one-time-code-isolated-test-secret-32-chars';
const ID = '6f1c0b9e-2d4a-4c1e-9b7a-3e5d2f1a0c8b';

beforeEach(() => { vi.stubEnv('JWT_SECRET', SECRET); });
afterEach(() => { vi.unstubAllEnvs(); });

describe('código de uso único do cadastro (Spec Endurecimento E5.2)', () => {
  it('validade de 15 minutos e 5 tentativas por código', () => {
    expect(SIGNUP_CODE_TTL_MS).toBe(15 * 60_000);
    expect(SIGNUP_CODE_MAX_ATTEMPTS).toBe(5);
  });

  it('gera 6 dígitos, com zeros à esquerda', () => {
    const codes = Array.from({ length: 5000 }, () => generateSignupCode());
    expect(codes.every((code) => /^\d{6}$/.test(code))).toBe(true);
    expect(codes.some((code) => code.startsWith('0'))).toBe(true);
    expect(new Set(codes).size).toBeGreaterThan(4900);
  });

  it('guarda HMAC-SHA256 de "<id>:<versão>:<código>" com chave HKDF do JWT_SECRET', () => {
    const key = Buffer.from(hkdfSync('sha256', SECRET, '', 'gestaonf/signup-code/v1', 32));
    expect(hashSignupCode(ID, 3, '012345')).toBe(createHmac('sha256', key).update(`${ID}:3:012345`).digest('hex'));
    expect(hashSignupCode(ID, 3, '012345')).toMatch(/^[0-9a-f]{64}$/);
  });

  it('a versão e o segredo entram no hash', () => {
    const stored = hashSignupCode(ID, 1, '123456');
    expect(hashSignupCode(ID, 2, '123456')).not.toBe(stored);
    vi.stubEnv('JWT_SECRET', 'outro-segredo-isolado-de-teste-32-chars');
    expect(hashSignupCode(ID, 1, '123456')).not.toBe(stored);
  });

  it('compara em tempo constante: certo, errado, outra versão e hash malformado', () => {
    const stored = hashSignupCode(ID, 1, '123456');
    expect(signupCodeMatches(stored, ID, 1, '123456')).toBe(true);
    expect(signupCodeMatches(stored, ID, 1, '123457')).toBe(false);
    expect(signupCodeMatches(stored, ID, 2, '123456')).toBe(false);
    expect(signupCodeMatches('abc', ID, 1, '123456')).toBe(false);
  });

  it('a comparação usa timingSafeEqual, para código certo e errado', () => {
    const stored = hashSignupCode(ID, 1, '123456');
    vi.mocked(timingSafeEqual).mockClear();
    expect(signupCodeMatches(stored, ID, 1, '123456')).toBe(true);
    expect(signupCodeMatches(stored, ID, 1, '654321')).toBe(false);
    expect(timingSafeEqual).toHaveBeenCalledTimes(2);
  });

  it('recusa JWT_SECRET ausente ou curto', () => {
    vi.stubEnv('JWT_SECRET', 'curto');
    expect(() => hashSignupCode(ID, 1, '123456')).toThrow('JWT_SECRET deve ter pelo menos 32 caracteres');
  });
});
