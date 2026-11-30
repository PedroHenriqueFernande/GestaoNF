import { describe, expect, it } from 'vitest';
import fastify from 'fastify';
import { trustProxySetting } from '../src/common/trust-proxy.js';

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
