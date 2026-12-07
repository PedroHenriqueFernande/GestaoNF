import { createSecureContext } from 'node:tls';
import forge from 'node-forge';
import { describe, expect, it } from 'vitest';
import { readPfx } from '../src/fiscal/certificate.service.js';

// A1 de teste autoassinado (CNPJ 12345678000195, válido até 2125), exportado com `openssl pkcs12 -export -legacy`:
// certificado cifrado com pbeWithSHA1And40BitRC2-CBC, formato comum em A1 ICP-Brasil e recusado pelo OpenSSL 3.
const LEGACY_PFX_BASE64 = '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';
const PASSPHRASE = 'senha-teste';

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
