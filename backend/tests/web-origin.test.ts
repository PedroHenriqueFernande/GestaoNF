// backend/tests/web-origin.test.ts
// Regra única de WEB_ORIGIN (Spec Nero propostas, seção 6) e regressão do link de convite (teste 17).
import { afterEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { publicFormLink, webOrigin } from '../src/common/web-origin.js';
import { EmailsService } from '../src/emails/emails.service.js';

afterEach(() => vi.unstubAllEnvs());

describe('webOrigin', () => {
  it('aceita https', () => {
    vi.stubEnv('WEB_ORIGIN', 'https://app.example.test');
    expect(webOrigin()?.origin).toBe('https://app.example.test');
  });
  it('aceita http em localhost e 127.0.0.1 fora de produção', () => {
    vi.stubEnv('NODE_ENV', 'development');
    vi.stubEnv('WEB_ORIGIN', 'http://localhost:3001');
    expect(webOrigin()?.origin).toBe('http://localhost:3001');
    vi.stubEnv('WEB_ORIGIN', 'http://127.0.0.1:3001');
    expect(webOrigin()?.origin).toBe('http://127.0.0.1:3001');
  });
  it('recusa http em produção (mesmo localhost) e http fora de localhost', () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('WEB_ORIGIN', 'http://localhost:3001');
    expect(webOrigin()).toBeNull();
    vi.stubEnv('NODE_ENV', 'development');
    vi.stubEnv('WEB_ORIGIN', 'http://app.example.test');
    expect(webOrigin()).toBeNull();
  });
  it('recusa URL com usuário ou senha e texto que não é URL', () => {
    vi.stubEnv('WEB_ORIGIN', 'https://user:secret@app.example.test');
    expect(webOrigin()).toBeNull();
    vi.stubEnv('WEB_ORIGIN', 'não é url');
    expect(webOrigin()).toBeNull();
  });
  it('publicFormLink monta /f/<slug> ou devolve null', () => {
    vi.stubEnv('WEB_ORIGIN', 'https://app.example.test');
    expect(publicFormLink('contato-site')).toBe('https://app.example.test/f/contato-site');
    vi.stubEnv('WEB_ORIGIN', 'ftp://app.example.test');
    expect(publicFormLink('contato-site')).toBeNull();
  });
});

describe('convite por e-mail (regressão)', () => {
  const invite = { id: randomUUID(), version: 1, email: 'convidado@example.test', name: 'Convidado', accountName: 'Conta', companies: ['Empresa'] };
  const ctx = { companyId: randomUUID(), userId: randomUUID() };
  function emails() {
    const service = new EmailsService(undefined as never, undefined as never, { requireKey: () => Buffer.alloc(32) } as never);
    const enqueue = vi.spyOn(service, 'enqueueInTx').mockResolvedValue(undefined as never);
    return { service, enqueue };
  }
  it('mantém o link de aceite com o token', async () => {
    vi.stubEnv('WEB_ORIGIN', 'https://app.example.test');
    const { service, enqueue } = emails();
    await service.enqueueInvitationInTx(undefined as never, ctx, invite, 'tok123');
    expect(enqueue.mock.calls[0][2].message).toContain('https://app.example.test/aceitar-convite#token=tok123');
  });
  it('WEB_ORIGIN inválido mantém a mensagem de erro', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('WEB_ORIGIN', 'http://app.example.test');
    await expect(emails().service.enqueueInvitationInTx(undefined as never, ctx, invite, 'tok123')).rejects.toThrow('WEB_ORIGIN inválido para convites');
  });
});
