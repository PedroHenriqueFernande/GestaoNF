import { describe, expect, it, vi } from 'vitest';
import fastify from 'fastify';
import { registerTrustProxyMismatchWarning, trustProxySetting } from '../src/common/trust-proxy.js';

describe('TRUST_PROXY (Spec §11.2)', () => {
  it('vazio ou false desliga', () => { expect(trustProxySetting(undefined)).toBe(false); expect(trustProxySetting('')).toBe(false); expect(trustProxySetting('false')).toBe(false); });
  it('aceita IPs ou CIDRs IPv4 e IPv6 explícitos', () => {
    expect(trustProxySetting('10.0.0.0/8, 172.16.0.1, 2001:db8::1, 2001:db8::/32'))
      .toEqual(['10.0.0.0/8', '172.16.0.1', '2001:db8::1', '2001:db8::/32']);
  });
  it.each(['true', '1', '0', 'loopback', '192.0.2.1,', '192.0.2.1/33', '::/129', '0.0.0.0/0', '::/0', 'fe80::1%eth0'])
    ('recusa configuração inválida ou ampla %s', (setting) => {
      expect(() => trustProxySetting(setting)).toThrow(/TRUST_PROXY/);
    });
  it('ignora o cabeçalho de peer não listado e separa clientes do proxy autorizado', async () => {
    const app = fastify({ trustProxy: trustProxySetting('198.51.100.2') });
    app.get('/', (request) => ({ ip: request.ip }));
    const requestFrom = (peer: string, forwarded: string) => app.inject({ url: '/', remoteAddress: peer, headers: { 'x-forwarded-for': forwarded } });
    try {
      expect((await requestFrom('198.51.100.1', '192.0.2.1')).json()).toEqual({ ip: '198.51.100.1' });
      expect((await requestFrom('198.51.100.2', '192.0.2.1')).json()).toEqual({ ip: '192.0.2.1' });
      expect((await requestFrom('198.51.100.2', '192.0.2.2')).json()).toEqual({ ip: '192.0.2.2' });
    } finally {
      await app.close();
    }
  });
});

describe('TRUST_PROXY em produção (Spec Endurecimento E1.1)', () => {
  const message = 'Em produção, defina TRUST_PROXY com os IPs/CIDRs do proxy reverso, ou false se a API recebe conexões diretas.';
  it.each(['', '   '])('vazio em produção derruba o boot (%j)', (setting) => {
    expect(() => trustProxySetting(setting, 'production')).toThrow(message);
  });
  it('false explícito é aceito em produção', () => {
    expect(trustProxySetting('false', 'production')).toBe(false);
  });
  it('lista explícita é aceita em produção', () => {
    expect(trustProxySetting('10.0.0.0/8', 'production')).toEqual(['10.0.0.0/8']);
  });
  it('fora de produção, vazio continua desligado', () => {
    expect(trustProxySetting('', 'development')).toBe(false);
  });
});

describe('aviso trust_proxy_mismatch (Spec Endurecimento E1.1)', () => {
  async function start(trust: false | string[]) {
    const app = fastify({ trustProxy: trust });
    const warn = vi.fn();
    registerTrustProxyMismatchWarning(app, trust, warn);
    app.get('/', async () => ({ ok: true }));
    await app.ready();
    return { app, warn };
  }
  it('proxy desligado: avisa uma única vez quando chega X-Forwarded-For, sem o valor do cabeçalho', async () => {
    const { app, warn } = await start(false);
    try {
      await app.inject({ url: '/' });
      expect(warn).not.toHaveBeenCalled();
      await app.inject({ url: '/', headers: { 'x-forwarded-for': '203.0.113.9' } });
      await app.inject({ url: '/', headers: { 'x-forwarded-for': '203.0.113.10' } });
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledWith({ event: 'trust_proxy_mismatch' });
    } finally {
      await app.close();
    }
  });
  it('proxy configurado: nunca avisa', async () => {
    const { app, warn } = await start(['198.51.100.2']);
    try {
      await app.inject({ url: '/', remoteAddress: '198.51.100.2', headers: { 'x-forwarded-for': '203.0.113.9' } });
      expect(warn).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });
});
