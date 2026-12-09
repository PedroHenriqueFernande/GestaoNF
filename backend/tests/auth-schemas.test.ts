import { BadRequestException } from '@nestjs/common';
import { describe, expect, it } from 'vitest';
import { parseInput } from '../src/common/validate.js';
import { loginSchema, registerSchema, signupResendSchema, signupVerifySchema } from '../src/auth/auth.schemas.js';

describe('loginSchema (Spec Endurecimento E1.4)', () => {
  it('recusa senha vazia e acima de 128 caracteres', () => {
    expect(() => parseInput(loginSchema, { email: 'a@b.com', password: 'x'.repeat(129), client: 'web' })).toThrow(BadRequestException);
    expect(() => parseInput(loginSchema, { email: 'a@b.com', password: '', client: 'web' })).toThrow(BadRequestException);
  });
  it('aceita 128 caracteres e normaliza o e-mail', () => {
    expect(parseInput(loginSchema, { email: 'A@B.com', password: 'x'.repeat(128), client: 'web' }).email).toBe('a@b.com');
  });
});

describe('schemas de cadastro (Spec Endurecimento E5.3-E5.5)', () => {
  const password = 'x'.repeat(12);
  it('cadastro: sem `client`, nome aparado, senha de 12 a 128 caracteres', () => {
    expect(parseInput(registerSchema, { name: ' Pessoa ', email: 'P@Example.test', password })).toEqual({ name: 'Pessoa', email: 'p@example.test', password });
    expect(() => parseInput(registerSchema, { name: 'Pessoa', email: 'p@example.test', password, client: 'web' })).toThrow(BadRequestException);
    expect(() => parseInput(registerSchema, { name: 'Pessoa', email: 'p@example.test', password: 'x'.repeat(11) })).toThrow(BadRequestException);
    expect(() => parseInput(registerSchema, { name: 'Pessoa', email: 'p@example.test', password: 'x'.repeat(129) })).toThrow(BadRequestException);
    expect(() => parseInput(registerSchema, { name: '   ', email: 'p@example.test', password })).toThrow(BadRequestException);
  });
  it('confirmação: código de exatamente 6 dígitos, comprovante de 43 caracteres base64url e `client` obrigatório (C-E5.1)', () => {
    const signupTicket = 'T'.repeat(43);
    expect(parseInput(signupVerifySchema, { email: 'P@Example.test', code: '012345', signupTicket, client: 'web' })).toEqual({ email: 'p@example.test', code: '012345', signupTicket, client: 'web' });
    for (const code of ['12345', '1234567', '12345a', ' 123456']) {
      expect(() => parseInput(signupVerifySchema, { email: 'p@example.test', code, signupTicket, client: 'web' })).toThrow(BadRequestException);
    }
    expect(() => parseInput(signupVerifySchema, { email: 'p@example.test', code: '123456', signupTicket })).toThrow(BadRequestException);
    expect(() => parseInput(signupVerifySchema, { email: 'p@example.test', code: '123456', client: 'web' })).toThrow(BadRequestException);
    for (const bad of ['curto', 'T'.repeat(44), `${'T'.repeat(42)}+`]) {
      expect(() => parseInput(signupVerifySchema, { email: 'p@example.test', code: '123456', signupTicket: bad, client: 'web' })).toThrow(BadRequestException);
    }
  });
  it('reenvio: só o e-mail', () => {
    expect(parseInput(signupResendSchema, { email: 'P@Example.test' })).toEqual({ email: 'p@example.test' });
    expect(() => parseInput(signupResendSchema, { email: 'p@example.test', name: 'Pessoa' })).toThrow(BadRequestException);
  });
});
