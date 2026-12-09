import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { createOpaqueToken, hashOpaqueToken } from '../src/common/opaque-token.js';

describe('token opaco (Spec Endurecimento E4.2)', () => {
  it('gera 32 bytes em base64url e devolve o sha256 em hex', () => {
    const { token, hash } = createOpaqueToken();
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(hash).toBe(createHash('sha256').update(token).digest('hex'));
    expect(createOpaqueToken().token).not.toBe(token);
  });

  it('aceita outro tamanho (refresh token de 48 bytes)', () => {
    expect(createOpaqueToken(48).token).toMatch(/^[A-Za-z0-9_-]{64}$/);
  });

  it('hashOpaqueToken é o sha256 em hex', () => {
    expect(hashOpaqueToken('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  });
});
