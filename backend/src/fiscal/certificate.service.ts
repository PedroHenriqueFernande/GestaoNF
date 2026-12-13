import { BadRequestException, ConflictException, Inject, Injectable, NotFoundException, ServiceUnavailableException, UnprocessableEntityException } from '@nestjs/common';
import { companyFiscalCertificateEvents, companyFiscalCertificates, companies } from '@gestaonf/database/schema';
import { and, eq, sql } from 'drizzle-orm';
import { createCipheriv, createDecipheriv, createPrivateKey, createPublicKey, randomBytes, randomUUID, X509Certificate } from 'node:crypto';
import { createSecureContext } from 'node:tls';
import forge from 'node-forge';
import { DatabaseService } from '../database/database.module.js';
import { readFile } from 'node:fs/promises';
import { requireMembershipPermission } from '../permissions/permission-resolver.js';

const MAX_PFX_BYTES = 2 * 1024 * 1024;
const CPF_OID = '2.16.76.1.3.1';
const CNPJ_OID = '2.16.76.1.3.3';

type CertificateView = {
  id: string; status: 'ACTIVE' | 'EXPIRED'; subjectTaxId: string; fingerprintSha256: string;
  serialNumber: string; subjectSummary: string; issuerSummary: string;
  notBefore: Date; notAfter: Date; createdAt: Date;
};

function findIdentity(cert: forge.pki.Certificate): { kind: 'PF' | 'PJ'; taxId: string } {
  const ext = cert.getExtension('subjectAltName') as { altNames?: Array<{ type: number; value: forge.asn1.Asn1[] }> } | undefined;
  const found: Array<{ kind: 'PF' | 'PJ'; taxId: string }> = [];
  for (const name of ext?.altNames ?? []) {
    if (name.type !== 0 || !Array.isArray(name.value)) continue;
    const oidNode = name.value.find((node) => node.type === forge.asn1.Type.OID);
    const valueNode = name.value.find((node) => node.tagClass === forge.asn1.Class.CONTEXT_SPECIFIC && node.type === 0);
    if (!oidNode || !valueNode || typeof oidNode.value !== 'string') continue;
    const kind = oidNode.value === forge.asn1.oidToDer(CPF_OID).getBytes() ? 'PF'
      : oidNode.value === forge.asn1.oidToDer(CNPJ_OID).getBytes() ? 'PJ' : null;
    if (!kind) continue;
    const inner = Array.isArray(valueNode.value) ? valueNode.value[0] : undefined;
    if (!inner || typeof inner.value !== 'string') continue;
    const value = inner.value.trim().toUpperCase();
    // The CPF otherName starts with eight birth-date positions; CNPJ is textual.
    const taxId = kind === 'PF' ? value.slice(8, 19) : value;
    if (kind === 'PF' ? /^\d{11}$/.test(taxId) : /^[A-Z0-9]{12}\d{2}$/.test(taxId)) found.push({ kind, taxId });
  }
  if (found.length !== 1) throw new UnprocessableEntityException('Não foi possível identificar um único CPF/CNPJ no certificado ICP-Brasil.');
  return found[0];
}

function loadsForTls(pfx: Buffer, passphrase: string) {
  try { createSecureContext({ pfx, passphrase }); return true; } catch { return false; }
}

// Muitos A1 ICP-Brasil ainda vêm cifrados com algoritmos legados (RC2-40), que o OpenSSL 3 do Node recusa.
// O node-forge já os abriu, então o PFX é regravado em AES-256 com a mesma senha, a chave e toda a cadeia.
function tlsReadyPfx(pfx: Buffer, passphrase: string, key: forge.pki.rsa.PrivateKey, leaf: forge.pki.Certificate, certs: forge.pki.Certificate[]) {
  if (loadsForTls(pfx, passphrase)) return pfx;
  const chain = [leaf, ...certs.filter((cert) => cert !== leaf)];
  const reencoded = Buffer.from(forge.asn1.toDer(forge.pkcs12.toPkcs12Asn1(key, chain, passphrase, { algorithm: 'aes256', count: 10_000 })).getBytes(), 'binary');
  if (!loadsForTls(reencoded, passphrase)) throw new UnprocessableEntityException('O PFX não pode ser usado pelo servidor para conexão TLS.');
  return reencoded;
}

export function readPfx(pfx: Buffer, passphrase: string) {
  if (pfx.length === 0 || pfx.length > MAX_PFX_BYTES || pfx[0] !== 0x30) throw new BadRequestException('Envie um arquivo PFX/P12 de até 2 MB.');
  let store: forge.pkcs12.Pkcs12Pfx;
  try {
    store = forge.pkcs12.pkcs12FromAsn1(forge.asn1.fromDer(pfx.toString('binary')), true, passphrase);
  } catch {
    throw new BadRequestException('O arquivo PFX/P12 ou sua senha é inválido.');
  }
  const keyBags = [
    ...(store.getBags({ bagType: forge.pki.oids.pkcs8ShroudedKeyBag })[forge.pki.oids.pkcs8ShroudedKeyBag] ?? []),
    ...(store.getBags({ bagType: forge.pki.oids.keyBag })[forge.pki.oids.keyBag] ?? []),
  ];
  if (keyBags.length !== 1 || !keyBags[0].key) throw new UnprocessableEntityException('O PFX deve conter uma chave privada A1 exportável.');
  let privateKey;
  try { privateKey = createPrivateKey(forge.pki.privateKeyToPem(keyBags[0].key)); }
  catch { throw new UnprocessableEntityException('Algoritmo de chave privada não suportado neste cadastro.'); }
  const publicDer = createPublicKey(privateKey).export({ format: 'der', type: 'spki' });
  const certBags = store.getBags({ bagType: forge.pki.oids.certBag })[forge.pki.oids.certBag] ?? [];
  const matches = certBags.filter((bag) => {
    if (!bag.cert) return false;
    try {
      const cert = new X509Certificate(forge.pki.certificateToPem(bag.cert));
      return cert.publicKey.export({ format: 'der', type: 'spki' }).equals(publicDer);
    } catch { return false; }
  });
  if (matches.length !== 1 || !matches[0].cert) throw new UnprocessableEntityException('A chave privada não corresponde a um único certificado no PFX.');
  const parsed = matches[0].cert;
  const x509 = new X509Certificate(forge.pki.certificateToPem(parsed));
  const identity = findIdentity(parsed);
  const now = Date.now();
  if (Date.parse(x509.validFrom) > now || Date.parse(x509.validTo) <= now) throw new UnprocessableEntityException('O certificado está fora do prazo de validade.');
  if (x509.ca) throw new UnprocessableEntityException('Envie o certificado da empresa, não um certificado de autoridade certificadora.');
  const keyUsage = parsed.getExtension('keyUsage') as { digitalSignature?: boolean } | undefined;
  if (keyUsage && keyUsage.digitalSignature !== true) throw new UnprocessableEntityException('O certificado não permite assinatura digital.');
  const extendedUsage = parsed.getExtension('extKeyUsage') as { clientAuth?: boolean } | undefined;
  if (extendedUsage && !extendedUsage.clientAuth) throw new UnprocessableEntityException('O certificado não permite autenticação TLS de cliente.');
  const usablePfx = tlsReadyPfx(pfx, passphrase, keyBags[0].key as forge.pki.rsa.PrivateKey, parsed, certBags.flatMap((bag) => bag.cert ? [bag.cert] : []));
  return { pfx: usablePfx, identity, fingerprintSha256: x509.fingerprint256.replaceAll(':', '').toLowerCase(), serialNumber: x509.serialNumber,
    subjectSummary: x509.subject.slice(0, 500), issuerSummary: x509.issuer.slice(0, 500),
    notBefore: new Date(x509.validFrom), notAfter: new Date(x509.validTo) };
}

@Injectable()
export class CertificateService {
  constructor(@Inject(DatabaseService) private readonly database: DatabaseService) {}

  async withSigningCredential<T>(companyId: string, use: (credential: { certificateId: string; key: string; cert: string; pfx: Buffer; passphrase: string }) => Promise<T>): Promise<T> {
    const credential = await this.credential(companyId);
    try {
      const [company] = await this.database.db.select({ taxId: companies.taxId, status: companies.status }).from(companies).where(eq(companies.id, companyId)).limit(1);
      const details = readPfx(credential.pfx, credential.passphrase);
      if (details.pfx !== credential.pfx) { credential.pfx.fill(0); credential.pfx = details.pfx; }
      if (!company || company.status !== 'ACTIVE' || details.identity.kind !== 'PJ' || company.taxId !== details.identity.taxId) throw new UnprocessableEntityException('O certificado precisa corresponder ao CNPJ da empresa ativa.');
      const bundlePath = process.env.NFSE_ICP_BRASIL_CA_BUNDLE;
      if (!bundlePath) throw new ServiceUnavailableException('Configure a cadeia confiável ICP-Brasil no servidor. O certificado validado localmente ainda não comprova confiança fiscal.');
      const bundle = await readFile(bundlePath, 'utf8').catch(() => { throw new ServiceUnavailableException('A cadeia ICP-Brasil configurada no servidor está indisponível.'); });
      const roots = bundle.match(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g);
      if (!roots?.length) throw new ServiceUnavailableException('O arquivo de autoridades ICP-Brasil não contém certificados válidos.');
      const store = forge.pkcs12.pkcs12FromAsn1(forge.asn1.fromDer(credential.pfx.toString('binary')), true, credential.passphrase);
      const bags = store.getBags({ bagType: forge.pki.oids.certBag })[forge.pki.oids.certBag] ?? [];
      const available = bags.flatMap(b => b.cert ? [b.cert] : []);
      const leaf = available.find(c => new X509Certificate(forge.pki.certificateToPem(c)).fingerprint256.replaceAll(':', '').toLowerCase() === details.fingerprintSha256)!;
      const chain = [leaf];
      for (let i = 0; i < 8 && !chain.at(-1)!.isIssuer(chain.at(-1)!); i++) {
        const issuer = available.find(c => c !== chain.at(-1) && chain.at(-1)!.isIssuer(c));
        if (!issuer) break;
        if (chain.includes(issuer)) throw new UnprocessableEntityException('Cadeia do certificado contém um ciclo.');
        chain.push(issuer);
      }
      try { forge.pki.verifyCertificateChain(forge.pki.createCaStore(roots), chain); }
      catch { throw new UnprocessableEntityException('O certificado não possui uma cadeia ICP-Brasil confiável. Certificados autoassinados locais não podem emitir no ambiente oficial.'); }
      const keys = [...(store.getBags({ bagType: forge.pki.oids.pkcs8ShroudedKeyBag })[forge.pki.oids.pkcs8ShroudedKeyBag] ?? []), ...(store.getBags({ bagType: forge.pki.oids.keyBag })[forge.pki.oids.keyBag] ?? [])];
      return await use({ ...credential, key: forge.pki.privateKeyToPem(keys[0].key!), cert: forge.pki.certificateToPem(leaf) });
    } finally { credential.pfx.fill(0); }
  }

  private key() {
    const encoded = process.env.FISCAL_CERTIFICATE_ENCRYPTION_KEY ?? '';
    const key = Buffer.from(encoded, 'base64');
    if (key.length !== 32) throw new ServiceUnavailableException('Configure FISCAL_CERTIFICATE_ENCRYPTION_KEY no servidor.');
    return key;
  }

  private keyId() {
    const id = process.env.FISCAL_CERTIFICATE_ENCRYPTION_KEY_ID ?? 'v1';
    if (!/^[a-zA-Z0-9_-]{1,40}$/.test(id)) throw new ServiceUnavailableException('Identificador da chave fiscal inválido.');
    return id;
  }

  private encrypt(companyId: string, id: string, pfx: Buffer, passphrase: string) {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.key(), iv);
    cipher.setAAD(Buffer.from(`${companyId}:${id}:${this.keyId()}`));
    const payload = Buffer.from(JSON.stringify({ pfx: pfx.toString('base64'), passphrase }), 'utf8');
    try {
      const ciphertext = Buffer.concat([cipher.update(payload), cipher.final()]);
      return [iv, cipher.getAuthTag(), ciphertext].map((part) => part.toString('base64')).join('.');
    } finally { payload.fill(0); }
  }

  async credential(companyId: string): Promise<{ certificateId: string; pfx: Buffer; passphrase: string }> {
    const [row] = await this.database.db.select().from(companyFiscalCertificates)
      .where(and(eq(companyFiscalCertificates.companyId, companyId), eq(companyFiscalCertificates.status, 'ACTIVE'))).limit(1);
    if (!row || !row.encryptedPayload || row.notAfter <= new Date()) throw new NotFoundException('Certificado ativo e válido não encontrado.');
    const previous = JSON.parse(process.env.FISCAL_CERTIFICATE_PREVIOUS_KEYS || '{}') as Record<string, string>;
    const key = row.encryptionKeyId === this.keyId() ? this.key() : Buffer.from(previous[row.encryptionKeyId] ?? '', 'base64');
    if (key.length !== 32) throw new ServiceUnavailableException('Chave de criptografia do certificado indisponível.');
    const [iv, tag, data] = row.encryptedPayload.split('.');
    const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'base64'));
    decipher.setAAD(Buffer.from(`${companyId}:${row.id}:${row.encryptionKeyId}`));
    decipher.setAuthTag(Buffer.from(tag, 'base64'));
    const raw = Buffer.concat([decipher.update(Buffer.from(data, 'base64')), decipher.final()]);
    try {
      const content = JSON.parse(raw.toString('utf8')) as { pfx: string; passphrase: string };
      return { certificateId: row.id, pfx: Buffer.from(content.pfx, 'base64'), passphrase: content.passphrase };
    } finally { raw.fill(0); }
  }

  async view(companyId: string): Promise<CertificateView | null> {
    const [row] = await this.database.db.select({ id: companyFiscalCertificates.id, subjectTaxId: companyFiscalCertificates.subjectTaxId,
      fingerprintSha256: companyFiscalCertificates.fingerprintSha256, serialNumber: companyFiscalCertificates.serialNumber,
      subjectSummary: companyFiscalCertificates.subjectSummary, issuerSummary: companyFiscalCertificates.issuerSummary,
      notBefore: companyFiscalCertificates.notBefore, notAfter: companyFiscalCertificates.notAfter, createdAt: companyFiscalCertificates.createdAt })
      .from(companyFiscalCertificates).where(and(eq(companyFiscalCertificates.companyId, companyId), eq(companyFiscalCertificates.status, 'ACTIVE'))).limit(1);
    return row ? { ...row, status: row.notAfter <= new Date() ? 'EXPIRED' : 'ACTIVE' } : null;
  }

  async install(companyId: string, userId: string, pfx: Buffer, passphrase: string) {
    await requireMembershipPermission(this.database.db, userId, companyId, 'company.certificate', 'POST /fiscal/certificate', 'write');
    if (!passphrase || passphrase.length > 1024) throw new BadRequestException('Informe a senha do certificado.');
    const details = readPfx(pfx, passphrase);
    const id = randomUUID();
    try {
      const encryptedPayload = this.encrypt(companyId, id, details.pfx, passphrase);
      await this.database.db.transaction(async (tx) => {
        await tx.execute(sql`SELECT id FROM companies WHERE id = ${companyId} FOR UPDATE`);
        await requireMembershipPermission(tx, userId, companyId, 'company.certificate', 'POST /fiscal/certificate', 'write');
        const [company] = await tx.select({ kind: companies.kind, taxId: companies.taxId, countryCode: companies.countryCode })
          .from(companies).where(and(eq(companies.id, companyId), eq(companies.status, 'ACTIVE'))).limit(1);
        if (!company) throw new NotFoundException('Empresa não encontrada.');
        if (!company.taxId || company.countryCode !== 'BR') throw new UnprocessableEntityException('Cadastre primeiro o CPF/CNPJ da empresa brasileira.');
        if (company.kind !== details.identity.kind || company.taxId !== details.identity.taxId)
          throw new UnprocessableEntityException('O CPF/CNPJ do certificado é diferente do cadastrado nesta empresa.');
        const [same] = await tx.select({ id: companyFiscalCertificates.id }).from(companyFiscalCertificates)
          .where(and(eq(companyFiscalCertificates.companyId, companyId), eq(companyFiscalCertificates.status, 'ACTIVE'), eq(companyFiscalCertificates.fingerprintSha256, details.fingerprintSha256))).limit(1);
        if (same) throw new ConflictException('Este certificado já foi cadastrado nesta empresa.');
        await tx.update(companyFiscalCertificates).set({ status: 'REPLACED', encryptedPayload: null, disabledAt: new Date() })
          .where(and(eq(companyFiscalCertificates.companyId, companyId), eq(companyFiscalCertificates.status, 'ACTIVE')));
        await tx.insert(companyFiscalCertificates).values({ id, companyId, status: 'ACTIVE', subjectTaxId: details.identity.taxId,
          fingerprintSha256: details.fingerprintSha256, serialNumber: details.serialNumber, subjectSummary: details.subjectSummary,
          issuerSummary: details.issuerSummary, notBefore: details.notBefore, notAfter: details.notAfter,
          encryptedPayload, encryptionKeyId: this.keyId(), createdByUserId: userId });
        await tx.insert(companyFiscalCertificateEvents).values({ companyId, certificateId: id, actorUserId: userId, action: 'INSTALLED' });
      });
    } finally { pfx.fill(0); details.pfx.fill(0); }
    return this.view(companyId);
  }

  async disable(companyId: string, userId: string) {
    await this.database.db.transaction(async (tx) => {
      await tx.execute(sql`SELECT id FROM companies WHERE id = ${companyId} FOR UPDATE`);
      await requireMembershipPermission(tx, userId, companyId, 'company.certificate', 'DELETE /fiscal/certificate', 'write');
      const [row] = await tx.update(companyFiscalCertificates).set({ status: 'DISABLED', encryptedPayload: null, disabledAt: new Date() })
        .where(and(eq(companyFiscalCertificates.companyId, companyId), eq(companyFiscalCertificates.status, 'ACTIVE'))).returning({ id: companyFiscalCertificates.id });
      if (!row) throw new NotFoundException('Nenhum certificado ativo nesta empresa.');
      await tx.insert(companyFiscalCertificateEvents).values({ companyId, certificateId: row.id, actorUserId: userId, action: 'DISABLED' });
    });
  }
}
