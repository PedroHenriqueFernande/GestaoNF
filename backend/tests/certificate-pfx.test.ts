import { createSecureContext } from 'node:tls';
import forge from 'node-forge';
import { describe, expect, it } from 'vitest';
import { readPfx } from '../src/fiscal/certificate.service.js';
import { LEGACY_PFX_BASE64, PASSPHRASE } from './fixtures/legacy-pfx.js';

const legacyPfx = () => Buffer.from(LEGACY_PFX_BASE64, 'base64');
const loadsForTls = (pfx: Buffer) => { try { createSecureContext({ pfx, passphrase: PASSPHRASE }); return true; } catch { return false; } };

function modernPfx() {
  const store = forge.pkcs12.pkcs12FromAsn1(forge.asn1.fromDer(legacyPfx().toString('binary')), true, PASSPHRASE);
  const key = store.getBags({ bagType: forge.pki.oids.pkcs8ShroudedKeyBag })[forge.pki.oids.pkcs8ShroudedKeyBag]![0].key!;
  const cert = store.getBags({ bagType: forge.pki.oids.certBag })[forge.pki.oids.certBag]![0].cert!;
  return Buffer.from(forge.asn1.toDer(forge.pkcs12.toPkcs12Asn1(key, [cert], PASSPHRASE, { algorithm: 'aes256' })).getBytes(), 'binary');
}

describe('readPfx', () => {
  it('regrava em AES-256 um PFX com criptografia legada para que o TLS do Node o aceite', () => {
    const original = legacyPfx();
    expect(loadsForTls(original)).toBe(false);

    const details = readPfx(original, PASSPHRASE);

    expect(details.pfx.equals(original)).toBe(false);
    expect(loadsForTls(details.pfx)).toBe(true);
    expect(details.identity).toEqual({ kind: 'PJ', taxId: '12345678000195' });
    const reread = readPfx(details.pfx, PASSPHRASE);
    expect(reread.pfx).toBe(details.pfx);
    expect(reread.fingerprintSha256).toBe(details.fingerprintSha256);
  });

  it('mantém intacto um PFX que o TLS do Node já aceita', () => {
    const original = modernPfx();
    expect(readPfx(original, PASSPHRASE).pfx).toBe(original);
  });

  it('recusa senha errada', () => {
    expect(() => readPfx(legacyPfx(), 'senha-errada')).toThrow('O arquivo PFX/P12 ou sua senha é inválido.');
  });
});
