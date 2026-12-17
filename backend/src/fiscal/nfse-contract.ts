import { readFile, readdir } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { DOMParser } from '@xmldom/xmldom';
import { validateXML } from 'xmllint-wasm';
import { SignedXml } from 'xml-crypto';
import { NFSE_ENVIRONMENTS, type NfseEnvironment } from './nfse-environments.js';
import type { NfseGroup, NfseSnapshot } from './nfse.types.js';
import { normalizeSimplesTotalTax } from './simples-regime.js';
import { isAnnexViiiNbsCode } from './ibs-cbs-tables.js';
import { rateE4 } from './nfse-withholding.js';
import { cents } from '../sales/sales-money.js';

// Chave de acesso de 50 posições como a SEFIN de fato gera: o código numérico final vem alfanumérico (ex.: ...00001BZXU5),
// embora o TSChaveNFSe publicado só aceite dígitos nesse trecho.
export const ACCESS_KEY_PATTERN = /^\d{8}[12][0-9A-Z]{14}\d{17}[0-9A-Z]{10}$/;
export const hash = (value: string) => createHash('sha256').update(value).digest('hex');
export const escapeXml = (value: string) => value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');
export const tag = (name: string, value: string | null | undefined) => value == null ? '' : `<${name}>${escapeXml(value)}</${name}>`;
/** Para o Simples, o grupo IBSCBS é obrigatório a partir de 2027 (Ato Conjunto RFB/CGIBS 4/2026). */
export const IBS_CBS_START = '2027-01-01';
export const requiresIbsCbs = (competence: string) => competence >= IBS_CBS_START;

const schemaCache = new Map<string, Promise<Array<{ fileName: string; contents: string }>>>();
/** Todos os XSD da pasta do pacote, lidos uma vez por pasta. O pacote oficial é copiado com correções locais comentadas ("GestaoNF <data>"); os nomes não são fixados aqui. */
function packageSchemas(dir: string) {
  let cached = schemaCache.get(dir);
  if (!cached) {
    const folder = new URL(`./contracts/${dir}/`, import.meta.url);
    cached = readdir(folder).then(names => Promise.all(names.filter(name => name.endsWith('.xsd')).map(async fileName => ({ fileName, contents: await readFile(new URL(fileName, folder), 'utf8') }))));
    cached.catch(() => schemaCache.delete(dir));
    schemaCache.set(dir, cached);
  }
  return cached;
}
type OfficialService = { name: string; specificGroup: string; incidenceAt: 'PROVIDER' | 'PERFORMANCE' | 'CUSTOMER' | 'UNKNOWN' };
const officialServices = JSON.parse(readFileSync(new URL('./contracts/homologation-20261124/services.json', import.meta.url), 'utf8')) as Record<string, OfficialService>;
const officialNbsCodes = new Set(JSON.parse(readFileSync(new URL('./contracts/homologation-20261124/nbs-codes.json', import.meta.url), 'utf8')) as string[]);
export const officialService = (code: string) => officialServices[code];
/** D20: Anexo B do pacote nacional ou Anexo VIII da RTC. Nenhuma das duas listas cobre a outra; a SEFIN aceitou NBS só do VIII (Etapa 0). */
export const isOfficialNbsCode = (code: string) => officialNbsCodes.has(code) || isAnnexViiiNbsCode(code);

/**
 * The national environment rejects a DPS (E0008) or event whose issue time is after its own processing time, so a clock only seconds ahead
 * of the government's breaks emission. Issue times are set back by this margin.
 */
export const EMISSION_SKEW_MS = 60_000;

/** Issue time for a DPS: backed off by the skew margin, unless that would move it to the day before the competence date (E0015, evaluated in Brasília time). */
export function emissionTimestamp(now: Date, competence: string, timeZone = 'America/Sao_Paulo') {
  const margin = new Date(now.getTime() - EMISSION_SKEW_MS);
  const day = (date: Date) => new Intl.DateTimeFormat('sv-SE', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(date);
  return (day(margin) < competence ? now : margin).toISOString();
}

/**
 * dhEmi/dhEvento no horário de Brasília, com o deslocamento explícito (ex.: 2026-12-07T17:38:56-03:00).
 * Em 07/12/2026 a SEFIN de Produção Restrita recusou com E0008 ("emissão posterior ao processamento") uma DPS com
 * dhEmi em UTC (+00:00) emitida 61 s antes do processamento: ela compara o horário sem aplicar o deslocamento.
 */
export function fiscalTimestamp(at: Date, timeZone = 'America/Sao_Paulo') {
  if (Number.isNaN(at.valueOf())) throw new Error('Data fiscal inválida.');
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', timeZoneName: 'longOffset' }).formatToParts(at).map((part) => [part.type, part.value]));
  const offset = parts.timeZoneName === 'GMT' ? '+00:00' : parts.timeZoneName.replace('GMT', '');
  return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:${parts.second}${offset}`;
}

export function dpsIdentifier(municipality: string, taxId: string, series: number, number: string) {
  if (!/^\d{7}$/.test(municipality) || !/^[A-Z0-9]{12}\d{2}$/.test(taxId) || !/^[1-9]\d{0,14}$/.test(number)) throw new Error('Identidade fiscal inválida.');
  return `DPS${municipality}2${taxId}${String(series).padStart(5, '0')}${number.padStart(15, '0')}`;
}

export const SIMPLES_TOTAL_TAX_CONTRACT_ERROR = 'Regime do Simples incompatível com o total aproximado de tributos da nota.';

/**
 * totTrib (xs:choice): MEI envia indTotTrib=0 (E0710); ME/EPP envia pTotTribSN (E0712). Outro regime nunca chega aqui
 * (a prévia barra com SIMPLES_REQUIRED); se chegar, a DPS não é montada (Spec Alíquota D11, RN10).
 * D17: DPS reservadas antes desta versão guardam o percentual só no input.
 */
function totalTaxTag(snapshot: NfseSnapshot) {
  if (snapshot.simplesOption === '2') return tag('indTotTrib', '0');
  const percent = snapshot.simplesOption === '3' ? normalizeSimplesTotalTax(snapshot.simplesTotalTaxPercent ?? snapshot.input.simplesTotalTaxPercent) : null;
  if (!percent) throw new Error(SIMPLES_TOTAL_TAX_CONTRACT_ERROR);
  return tag('pTotTribSN', percent);
}

export function buildDps(snapshot: NfseSnapshot, group: NfseGroup, number: string, issuedAt: string) {
  const { issuer, customer, series } = snapshot;
  if (!snapshot.environment || !series || !issuer.taxId || !issuer.cityIbgeCode || !customer.taxId || !group.nationalTaxCode || !group.municipalityIbgeCode) throw new Error('Dados insuficientes para gerar a DPS.');
  const issuedDate = new Date(issuedAt);
  if (Number.isNaN(issuedDate.valueOf())) throw new Error('Data de emissao invalida.');
  const fiscalIssuedAt = fiscalTimestamp(issuedDate);
  const id = dpsIdentifier(issuer.cityIbgeCode, issuer.taxId, series.number, number);
  const address = customer.cityIbgeCode && customer.postalCode && customer.street && customer.number && customer.district
    ? `<end><endNac>${tag('cMun', customer.cityIbgeCode)}${tag('CEP', customer.postalCode)}</endNac>${tag('xLgr', customer.street)}${tag('nro', customer.number)}${tag('xBairro', customer.district)}</end>` : '';
  const input = snapshot.input;
  const subst = snapshot.substitution;
  if (subst && (!ACCESS_KEY_PATTERN.test(subst.accessKey) || !['01', '02', '03', '04', '05', '99'].includes(subst.reasonCode) || (subst.reasonCode === '99' && !subst.reasonText))) throw new Error('Dados de substituição inválidos.');
  const substitution = subst ? `<subst>${tag('chSubstda', subst.accessKey)}${tag('cMotivo', subst.reasonCode)}${tag('xMotivo', subst.reasonText)}</subst>` : '';
  const totalTax = totalTaxTag(snapshot);
  const withholding = group.withholding ?? null;
  if (withholding && snapshot.simplesOption !== '3') throw new Error('Retenção na NFS-e só para ME/EPP.');
  const issRate = withholding?.issRatePercent ?? null;
  // pAliq (TSDec1V2): 2 casas, de 0,01 a 5,00 (LC 116, art. 8º-A).
  if ((group.issWithholding || issRate) && !(issRate && /^\d\.\d{2}$/.test(issRate) && rateE4(issRate) > 0n && rateE4(issRate) <= 50000n)) throw new Error('Retenção do ISS sem alíquota válida.');
  if (withholding?.inss && !(cents(withholding.inss.amount) > 0n && cents(withholding.inss.amount) < cents(group.grossAmount))) throw new Error('Retenção de INSS fora do intervalo aceito pela SEFIN.');
  // tribMun → tribFed → totTrib (XSD 1.01 e 1.02). tpRetISSQN 2 = retido pelo tomador; pAliq só com retenção (E0621, E0625); vRetCP em (0, vServ) (E0699).
  const tribMun = `<tribMun>${tag('tribISSQN', '1')}${tag('tpRetISSQN', issRate ? '2' : '1')}${issRate ? tag('pAliq', issRate) : ''}</tribMun>`;
  const tribFed = withholding?.inss ? `<tribFed>${tag('vRetCP', withholding.inss.amount)}</tribFed>` : '';
  const layout = NFSE_ENVIRONMENTS[snapshot.environment].layoutVersion;
  // NT 009 (1.02): finNFSe e indDest obrigatórios e cNBS antes de xDescServ. No 1.01 (NT 004) os dois não existem e cNBS vem depois (D16).
  const nt009 = layout === '1.02';
  const serviceText = nt009 ? `${tag('cNBS', group.nbsCode)}${tag('xDescServ', group.description)}` : `${tag('xDescServ', group.description)}${tag('cNBS', group.nbsCode)}`;
  const ibsCbs = group.ibsCbs ?? null;
  if (requiresIbsCbs(group.competence) && !ibsCbs) throw new Error('Competência a partir de 2027 exige o grupo IBS/CBS.');
  if (!requiresIbsCbs(group.competence) && ibsCbs) throw new Error('Grupo IBS/CBS só para competência a partir de 2027.');
  // Spec IBS/CBS 10: último filho de infDPS. NT 009 (1.02) sem finNFSe/indDest no grupo; NT 004 (1.01) com eles e com gIBSCBS.
  const ibsCbsXml = !ibsCbs ? '' : nt009
    ? `<IBSCBS>${tag('cIndOp', ibsCbs.operationIndicatorCode)}<valores><trib>${tag('CST', ibsCbs.cst)}${tag('cClassTrib', ibsCbs.classCode)}</trib></valores></IBSCBS>`
    : `<IBSCBS>${tag('finNFSe', '0')}${tag('cIndOp', ibsCbs.operationIndicatorCode)}${tag('indDest', '0')}<valores><trib><gIBSCBS>${tag('CST', ibsCbs.cst)}${tag('cClassTrib', ibsCbs.classCode)}</gIBSCBS></trib></valores></IBSCBS>`;
  const xml = `<?xml version="1.0" encoding="UTF-8"?><DPS xmlns="http://www.sped.fazenda.gov.br/nfse" versao="${layout}"><infDPS Id="${id}">${tag('tpAmb', NFSE_ENVIRONMENTS[snapshot.environment].tpAmb)}${tag('dhEmi', fiscalIssuedAt)}${tag('verAplic', 'GestaoNF-1.0')}${tag('serie', String(series.number))}${tag('nDPS', number)}${tag('dCompet', group.competence)}${tag('tpEmit', '1')}${nt009 ? tag('finNFSe', '0') : ''}${tag('cLocEmi', issuer.cityIbgeCode)}${substitution}<prest>${tag('CNPJ', issuer.taxId)}${snapshot.simplesOption === '2' ? '' : tag('IM', issuer.municipalRegistration)}<regTrib>${tag('opSimpNac', snapshot.simplesOption)}${snapshot.simplesOption === '3' ? tag('regApTribSN', snapshot.simplesTaxationRegime) : ''}${tag('regEspTrib', snapshot.specialTaxRegime)}</regTrib></prest><toma>${tag(customer.taxId.length === 11 ? 'CPF' : 'CNPJ', customer.taxId)}${tag('xNome', customer.name)}${address}${tag('email', customer.email)}</toma>${nt009 ? tag('indDest', '0') : ''}<serv><locPrest>${tag('cLocPrestacao', group.municipalityIbgeCode)}</locPrest><cServ>${tag('cTribNac', group.nationalTaxCode)}${snapshot.simplesOption === '2' ? '' : tag('cTribMun', group.municipalTaxCode)}${serviceText}</cServ></serv><valores><vServPrest>${tag('vServ', group.grossAmount)}</vServPrest>${group.discountAmount === '0.00' ? '' : `<vDescCondIncond>${tag('vDescIncond', group.discountAmount)}</vDescCondIncond>`}<trib>${tribMun}${tribFed}<totTrib>${totalTax}</totTrib></trib></valores>${ibsCbsXml}</infDPS></DPS>`;
  return { id, xml };
}

export type FiscalXmlKind = 'DPS' | 'NFSe' | 'pedRegEvento' | 'evento';
export async function validateFiscalXml(xml: string, kind: FiscalXmlKind, environment: NfseEnvironment) {
  if (Buffer.byteLength(xml) > 2 * 1024 * 1024 || /<!DOCTYPE|<!ENTITY/i.test(xml)) throw new Error('XML fiscal inválido ou acima do limite.');
  const dir = NFSE_ENVIRONMENTS[environment].schemaDir;
  if (!dir) throw new Error('Pacote fiscal do ambiente não registrado.');
  const all = await packageSchemas(dir);
  const main = all.filter(schema => new RegExp(`^${kind}_v\\d+\\.\\d+\\.xsd$`).test(schema.fileName));
  if (main.length !== 1) throw new Error(`Esquema ${kind} não encontrado no pacote fiscal do ambiente.`);
  const result = await validateXML({ xml: [{ fileName: `${kind}.xml`, contents: xml }], schema: [main[0]], preload: all, maxMemoryPages: 1024 });
  return { valid: result.valid, errors: result.errors.slice(0, 8).map(e => e.message.slice(0, 700)) };
}

export type SignatureProfile = 'RSA_SHA1' | 'RSA_SHA256';
export function signDps(xml: string, key: string, cert: string, profile: SignatureProfile) { return signXml(xml, 'infDPS', key, cert, profile); }

export function signXml(xml: string, element: 'infDPS' | 'infPedReg' | 'infEvento' | 'infNFSe', key: string, cert: string, profile: SignatureProfile) {
  const sha1 = profile === 'RSA_SHA1';
  const signature = new SignedXml({ privateKey: key, publicCert: cert, signatureAlgorithm: sha1 ? 'http://www.w3.org/2000/09/xmldsig#rsa-sha1' : 'http://www.w3.org/2001/04/xmldsig-more#rsa-sha256', canonicalizationAlgorithm: 'http://www.w3.org/TR/2001/REC-xml-c14n-20010315' });
  signature.addReference({ xpath: `//*[local-name(.)='${element}']`, transforms: ['http://www.w3.org/2000/09/xmldsig#enveloped-signature', 'http://www.w3.org/TR/2001/REC-xml-c14n-20010315'], digestAlgorithm: sha1 ? 'http://www.w3.org/2000/09/xmldsig#sha1' : 'http://www.w3.org/2001/04/xmlenc#sha256' });
  signature.computeSignature(xml, { location: { reference: `//*[local-name(.)='${element}']`, action: 'after' } });
  const signed = signature.getSignedXml();
  const document = parseFiscalXml(signed);
  // Verify the signature we just created (a direct child of the root), never a nested one such as the DPS embedded in a NFSe.
  const node = Array.from(document.getElementsByTagNameNS('http://www.w3.org/2000/09/xmldsig#', 'Signature')).find(candidate => candidate.parentNode === document.documentElement);
  if (!node) throw new Error('Assinatura do documento fiscal não encontrada.');
  const verifier = new SignedXml({ publicCert: cert, getCertFromKeyInfo: () => null });
  verifier.loadSignature(node.toString());
  if (!verifier.checkSignature(signed) || verifier.getSignedReferences().length !== 1) throw new Error('Falha na conferência da assinatura do documento fiscal.');
  return signed;
}

export function parseFiscalXml(xml: string) {
  if (Buffer.byteLength(xml) > 2 * 1024 * 1024 || /<!DOCTYPE|<!ENTITY/i.test(xml)) throw new Error('XML fiscal inválido.');
  return new DOMParser({ onError: level => { if (level !== 'warning') throw new Error('XML fiscal malformado.'); } }).parseFromString(xml, 'application/xml');
}
