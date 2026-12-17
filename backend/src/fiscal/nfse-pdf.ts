import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import PDFDocument from 'pdfkit';
import QRCode from 'qrcode';
import type { Element as XmlElement } from '@xmldom/xmldom';
import { DANFSE, DANFSE_BLOCKS, DANFSE_HEADER, MUNICIPALITY_MAX_CHARS, type Box } from './danfse-layout.js';
import { parseFiscalXml } from './nfse-contract.js';
import type { NfseParty, NfsePreview } from './nfse.types.js';

const money = (value: string) => new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' }).format(Number(value));
const date = (value: string) => value.split('-').reverse().join('/');
const shown = (value: string | null | undefined) => value || '—';

/** Logomarca horizontal da NFS-e (720×144, fundo transparente) para o cabeçalho do DANFSe. */
const NFSE_LOGO = readFileSync(new URL('./assets/nfse-logo.png', import.meta.url));

type Field = [string, string | null | undefined];
type Doc = InstanceType<typeof PDFDocument>;

/** Blocos do DANFSe (faixa de seção, grade de campos e caixa de texto), comuns à prévia e à nota autorizada. */
function layout(pdf: Doc) {
  const width = pdf.page.width - 56;
  const left = 28;
  const ensure = (height: number) => { if (pdf.y + height > pdf.page.height - 42) pdf.addPage(); };
  const section = (title: string) => {
    ensure(25);
    const y = pdf.y;
    pdf.fillColor('#eeeeee').rect(left, y, width, 18).fill();
    pdf.strokeColor('#6d767c').lineWidth(.5).rect(left, y, width, 18).stroke();
    pdf.fillColor('#252d32').font('Helvetica-Bold').fontSize(8).text(title.toUpperCase(), left + 6, y + 5, { width: width - 12 });
    pdf.y = y + 18;
  };
  const fields = (values: Field[], columns = 3) => {
    const columnWidth = width / columns;
    const height = 37;
    for (let offset = 0; offset < values.length; offset += columns) {
      ensure(height);
      const y = pdf.y;
      for (let col = 0; col < columns; col++) {
        const entry = values[offset + col];
        const x = left + col * columnWidth;
        pdf.strokeColor('#c1c8cc').lineWidth(.5).rect(x, y, columnWidth, height).stroke();
        if (!entry) continue;
        pdf.fillColor('#515e65').font('Helvetica-Bold').fontSize(6.6).text(entry[0].toUpperCase(), x + 5, y + 5, { width: columnWidth - 10, height: 12, ellipsis: true });
        pdf.fillColor('#252d32').font('Helvetica').fontSize(8).text(shown(entry[1]), x + 5, y + 17, { width: columnWidth - 10, height: 16, ellipsis: true });
      }
      pdf.y = y + height;
    }
  };
  const note = (text: string, minimum = 25) => {
    const height = Math.max(minimum, pdf.heightOfString(text, { width: width - 12 }) + 14);
    ensure(height);
    const y = pdf.y;
    pdf.strokeColor('#c1c8cc').lineWidth(.5).rect(left, y, width, height).stroke();
    pdf.fillColor('#303b42').font('Helvetica').fontSize(8).text(text, left + 6, y + 7, { width: width - 12, height: height - 10 });
    pdf.y = y + height;
  };
  /**
   * Cabeçalho cinza em três blocos, cada um centralizado na altura da faixa: à esquerda a logomarca da NFS-e; no meio
   * título, subtítulo e o aviso opcional em vermelho, centralizados; à direita duas linhas.
   */
  const header = (title: string, subtitle: string, right: [string, string], warning?: string) => {
    const height = 60, pad = 10, y = pdf.y, middle = y + height / 2;
    pdf.fillColor('#eeeeee').rect(left, y, width, height).fill();
    pdf.strokeColor('#6d767c').lineWidth(.5).rect(left, y, width, height).stroke();
    pdf.image(NFSE_LOGO, left + pad, middle - 15, { fit: [150, 30], valign: 'center' });

    const rightWidth = 160, centerLeft = left + 230, centerWidth = left + width - rightWidth - pad - 8 - centerLeft;
    const lines: Array<[string, number, string, string]> = [[title, 10, 'Helvetica-Bold', '#252d32'], [subtitle, 8, 'Helvetica-Bold', '#252d32'], ...(warning ? [[warning, 8, 'Helvetica-Bold', '#b3261e'] as [string, number, string, string]] : [])];
    const gap = 3;
    let lineY = middle - (lines.reduce((total, [, size]) => total + size * 1.2, 0) + gap * (lines.length - 1)) / 2;
    for (const [text, size, font, color] of lines) {
      pdf.fillColor(color).font(font).fontSize(size).text(text, centerLeft, lineY, { width: centerWidth, align: 'center', lineBreak: false });
      lineY += size * 1.2 + gap;
    }
    const rightX = left + width - pad - rightWidth;
    pdf.fillColor('#252d32').font('Helvetica').fontSize(7);
    pdf.text(right[0], rightX, middle - 11, { width: rightWidth, align: 'right', lineBreak: false });
    pdf.text(right[1], rightX, middle + 3, { width: rightWidth, align: 'right', lineBreak: false });
    pdf.y = y + height;
  };
  return { pdf, width, left, ensure, section, fields, note, header };
}

/** Marca d'água diagonal (de baixo à esquerda para cima à direita), clara e por cima do conteúdo, como nos documentos não válidos. */
function stamp(pdf: Doc, text: string) {
  const { width, height } = pdf.page;
  const angle = Math.atan2(height, width) * 180 / Math.PI;
  // ~60% da diagonal (medido a 100 pt): mais que isso, a espessura das letras sai da folha perto dos cantos.
  pdf.font('Helvetica-Bold').fontSize(100);
  const size = Math.min(96, 0.6 * Math.hypot(width, height) / pdf.widthOfString(text, { characterSpacing: 2 }) * 100);
  pdf.save().fillColor('#1f2a30').fillOpacity(.11).fontSize(size).translate(width / 2, height / 2).rotate(-angle);
  const textWidth = pdf.widthOfString(text, { characterSpacing: 2 });
  pdf.text(text, -textWidth / 2, -size * .36, { lineBreak: false, characterSpacing: 2 });
  pdf.restore();
}

/** `watermark(texto)` vale para a página atual e as seguintes, até mudar; `null` remove. */
function render(title: string, draw: (doc: Doc, watermark: (text: string | null) => void) => void): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const pdf = new PDFDocument({ size: 'A4', margin: 28, bufferPages: true, info: { Title: title, Author: 'GestãoNF' } });
    const chunks: Buffer[] = [];
    pdf.on('data', chunk => chunks.push(Buffer.from(chunk)));
    pdf.on('end', () => resolve(Buffer.concat(chunks)));
    pdf.on('error', reject);
    const marks: Array<string | null> = [];
    let mark: string | null = null;
    const current = () => { const range = pdf.bufferedPageRange(); return range.start + range.count - 1; };
    pdf.on('pageAdded', () => { marks[current()] = mark; });
    const watermark = (text: string | null) => { mark = text; marks[current()] = text; };
    try {
      draw(pdf, watermark);
      // Por último, para ficar por cima das faixas cinzas das seções.
      marks.forEach((text, page) => { if (text) { pdf.switchToPage(page); stamp(pdf, text); } });
      pdf.end();
    } catch (error) { reject(error); }
  });
}

export function nfsePreviewPdf(preview: NfsePreview): Promise<Buffer> {
  return render(`Prévia NFS-e — pedido ${preview.orderCode}`, (doc, watermark) => {
    const { pdf, width, left, ensure, section, fields, note, header } = layout(doc);
    const party = (title: string, value: NfseParty, extra?: string | null, issuer = false) => {
      section(title);
      const identity: Field[] = [['Nome / nome empresarial', value.name], ['CPF / CNPJ', value.taxId]];
      if (issuer) identity.push(['Inscrição municipal', value.municipalRegistration]);
      fields([
        ...identity,
        ['Endereço', [value.street, value.number, value.district].filter(Boolean).join(', ')],
        ['Município / UF', [value.cityName, value.stateCode].filter(Boolean).join(' / ')],
        ['Código IBGE / CEP', [value.cityIbgeCode, value.postalCode].filter(Boolean).join(' / ')],
        ['E-mail', value.email], ['Simples Nacional', extra],
      ]);
    };
    for (const [index, group] of preview.groups.entries()) {
      if (index) pdf.addPage();
      const environment = preview.environment === 'HOMOLOGATION' ? 'Homologação' : preview.environment === 'PRODUCTION' ? 'Produção' : 'Não configurado';
      watermark('NOTA NÃO OFICIAL');
      header('Prévia da NFS-e', 'Documento Auxiliar da NFS-e', [`Município: ${shown(preview.issuer.cityName)}`, `Ambiente da série: ${environment}`], 'NFS-e sem validade jurídica');

      section('Identificação da NFS-e');
      fields([
        ['Chave de acesso da NFS-e', 'Atribuída após autorização'], ['Número da NFS-e', 'Não emitida'], ['Competência', date(group.competence)],
        ['Data/hora de emissão da NFS-e', null], ['Número da DPS', 'Não reservado'], ['Série da DPS', preview.series?.number.toString()],
        ['Emitente', 'Prestador'], ['Situação', 'Prévia, sem autorização'], ['Finalidade', 'Emissão normal prevista'],
      ]);
      party('Prestador / fornecedor', preview.issuer, preview.simplesOption === '2' ? 'MEI / SIMEI' : preview.simplesOption === '3' ? 'ME/EPP no Simples Nacional' : null, true);
      party('Tomador / adquirente', preview.customer);
      section('Serviço prestado');
      fields([['Código de tributação nacional / municipal', [group.nationalTaxCode, group.municipalTaxCode].filter(Boolean).join(' / ')], ['Código NBS', group.nbsCode], ['Local da prestação · IBGE', group.municipalityIbgeCode]]);
      note(`Descrição do serviço\n${group.description || '—'}`, 40);
      section('Tributação municipal (ISSQN)');
      fields([['Tributação prevista', 'Operação sujeita ao ISSQN'], ['Retenção do ISSQN', group.issWithholding ? 'Retido pelo tomador' : 'Não retido'], ['ISSQN apurado', 'Apurado na autorização']]);
      section('Tributação federal e IBS/CBS');
      note('Campos calculados e autorizados pelo ambiente nacional serão apresentados no documento fiscal emitido.');
      section('Valor total da NFS-e · prévia');
      fields([['Valor da operação / serviço', money(group.grossAmount)], ['Desconto', money(group.discountAmount)], ['Valor previsto', money(group.totalAmount)]]);
      section('Informações complementares');
      const totalTax = preview.simplesTotalTaxPercent ?? preview.input.simplesTotalTaxPercent;
      note(`Pedido #${preview.orderCode}. ${totalTax ? `Total aproximado de tributos informado: ${totalTax}%.` : 'Total aproximado de tributos ainda não informado.'} Os valores fiscais definitivos dependem da autorização.`);
      ensure(30);
      pdf.fillColor('#68777f').font('Helvetica').fontSize(7).text(`Prévia ${index + 1} de ${preview.groups.length} · Gerada em ${new Date(preview.generatedAt).toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' })} · Nenhuma NFS-e foi emitida`, left, pdf.y + 9, { width });
    }
  });
}

export type AuthorizedNfse = { officialXml: string; status: 'AUTHORIZED' | 'CANCELLED' | 'SUBSTITUTED' };
export type DanfseContent = { accessKey: string; qrUrl: string; banner: string | null; watermark: 'CANCELADA' | 'SUBSTITUÍDA' | null;
  municipality: string; generator: string; environment: string; values: Record<string, string>; suppressed: Record<string, string>; complementary: string };

const NS = 'http://www.sped.fazenda.gov.br/nfse';
const DASH = '-'; // nota 12: campo sem informação no XML
/**
 * Descrições das opções do leiaute (XSD local, Anexo I do leiaute e NT 008). Código sem descrição conhecida é exibido como veio.
 * cStat: 101 não consta do XSD nem do Anexo I; as demais situações são as do enum TStat.
 */
const OPTIONS = {
  tpEmit: { '1': 'Prestador', '2': 'Tomador', '3': 'Intermediário' },
  ambGer: { '1': 'Prefeitura', '2': 'Sistema Nacional da NFS-e' },
  tpAmb: { '1': 'Produção', '2': 'Homologação' },
  opSimpNac: { '1': 'Não Optante', '2': 'Optante - Microempreendedor Individual (MEI)', '3': 'Optante - Microempresa ou Empresa de Pequeno Porte (ME/EPP)' },
  tribISSQN: { '1': 'Operação Tributável', '2': 'Imunidade', '3': 'Exportação de Serviço', '4': 'Não Incidência' },
  tpRetISSQN: { '1': 'Não Retido', '2': 'Retido pelo Tomador', '3': 'Retido pelo Intermediário' },
  regEspTrib: { '0': 'Nenhum', '1': 'Ato Cooperado (Cooperativa)', '2': 'Estimativa', '3': 'Microempresa Municipal', '4': 'Notário ou Registrador', '5': 'Profissional Autônomo', '6': 'Sociedade de Profissionais', '9': 'Outros' },
  cStat: { '100': 'NFS-e Gerada', '102': 'NFS-e de Decisão Judicial ou Administrativa', '103': 'NFS-e Avulsa', '107': 'NFS-e MEI' },
  finNFSe: { '0': 'NFS-e regular' },
  regApTribSN: {
    '1': 'Regime de apuração dos tributos federais e municipal pelo Simples Nacional',
    '2': 'Regime de apuração dos tributos federais pelo SN e o ISSQN pela NFS-e conforme respectiva legislação municipal do tributo',
    '3': 'Regime de apuração dos tributos federais e municipal pela NFS-e conforme respectivas legislações federal e municipal de cada tributo',
  },
} as const satisfies Record<string, Record<string, string>>;
const describe = (table: keyof typeof OPTIONS, code: string | null) => code ? (OPTIONS[table] as Record<string, string>)[code] ?? code : null;

const children = (scope: XmlElement | undefined) => scope ? Array.from({ length: scope.childNodes.length }, (_, i) => scope.childNodes.item(i))
  .filter((node): node is XmlElement => !!node && node.nodeType === 1 && (node as XmlElement).namespaceURI === NS) : [];
/** Caminho por filhos diretos: evita confundir infNFSe/valores com infDPS/valores. */
const at = (scope: XmlElement | undefined, ...names: string[]) => names.reduce<XmlElement | undefined>((node, name) => children(node).find(c => c.localName === name), scope);
const read = (scope: XmlElement | undefined, ...names: string[]) => at(scope, ...names)?.textContent?.trim() || null;

const fmt = {
  money: (v: string | null) => v ? new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' }).format(Number(v)) : null,
  percent: (v: string | null) => v ? `${Number(v).toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}%` : null,
  date: (v: string | null) => v ? v.slice(0, 10).split('-').reverse().join('/') : null,
  dateTime: (v: string | null) => v ? new Intl.DateTimeFormat('pt-BR', { timeZone: 'America/Sao_Paulo', dateStyle: 'short', timeStyle: 'medium' }).format(new Date(v)).replace(',', '') : null,
  taxId: (v: string | null) => !v ? null : v.length === 14 ? v.replace(/^(.{2})(.{3})(.{3})(.{4})(.{2})$/, '$1.$2.$3/$4-$5') : v.length === 11 ? v.replace(/^(\d{3})(\d{3})(\d{3})(\d{2})$/, '$1.$2.$3-$4') : v,
  cep: (v: string | null) => v ? v.replace(/^(\d{2})(\d{3})(\d{3})$/, '$1.$2-$3') : null,
  taxCode: (v: string | null) => v ? v.replace(/^(\d{2})(\d{2})(\d{2})$/, '$1.$2.$3') : null,
  nbs: (v: string | null) => v ? v.replace(/^(\d)(\d{4})(\d{2})(\d{2})$/, '$1.$2.$3.$4') : null,
};
/** Primeiro valor não nulo: cada leiaute guarda o mesmo dado num caminho (D21). */
const first = (...values: Array<string | null>) => values.find(value => value !== null) ?? null;
const join = (parts: Array<string | null>, separator = ' / ') => parts.some(Boolean) ? parts.map(p => p ?? DASH).join(separator) : null;
const truncate = (text: string, max?: number) => max && text.length > max ? `${text.slice(0, max - 3)}...` : text;

export function danfseContent(document: AuthorizedNfse): DanfseContent {
  const root = parseFiscalXml(document.officialXml).documentElement as unknown as XmlElement;
  const inf = at(root, 'infNFSe');
  const dps = at(inf, 'DPS', 'infDPS');
  if (!inf || !dps) throw new Error('XML oficial da NFS-e sem infNFSe/infDPS.');
  const accessKey = (inf.getAttribute('Id') ?? '').replace(/^NFS/, '');
  const emit = at(inf, 'emit');
  const emitCity = read(emit, 'enderNac', 'cMun');
  const emitUf = read(emit, 'enderNac', 'UF');
  const cityOf = (party: XmlElement | undefined) => {
    const ext = read(party, 'end', 'endExt', 'xCidade');
    if (ext) return ext;
    // O XML só traz o nome do município do emitente (xLocEmi); para outro município não há nome no XML (nota 12).
    return read(party, 'end', 'endNac', 'cMun') && read(party, 'end', 'endNac', 'cMun') === emitCity ? join([read(inf, 'xLocEmi'), emitUf]) : null;
  };
  const party = (prefix: string, node: XmlElement | undefined, fallback?: XmlElement) => ({
    [`${prefix}.taxId`]: fmt.taxId(read(node, 'CNPJ') ?? read(node, 'CPF') ?? read(node, 'NIF') ?? read(fallback, 'CNPJ') ?? read(fallback, 'CPF')),
    [`${prefix}.im`]: read(node, 'IM') ?? read(fallback, 'IM'),
    [`${prefix}.phone`]: read(node, 'fone') ?? read(fallback, 'fone'),
    [`${prefix}.name`]: read(node, 'xNome') ?? read(fallback, 'xNome'),
    [`${prefix}.city`]: cityOf(node) ?? (fallback ? join([read(inf, 'xLocEmi'), emitUf]) : null),
    [`${prefix}.ibgeCep`]: join([read(node, 'end', 'endNac', 'cMun') ?? read(fallback, 'enderNac', 'cMun'), fmt.cep(read(node, 'end', 'endNac', 'CEP') ?? read(fallback, 'enderNac', 'CEP')) ?? read(node, 'end', 'endExt', 'cEndPost')]),
    [`${prefix}.address`]: [read(node, 'end', 'xLgr') ?? read(fallback, 'enderNac', 'xLgr'), read(node, 'end', 'nro') ?? read(fallback, 'enderNac', 'nro'), read(node, 'end', 'xCpl') ?? read(fallback, 'enderNac', 'xCpl'), read(node, 'end', 'xBairro') ?? read(fallback, 'enderNac', 'xBairro')].filter(Boolean).join(', ') || null,
    [`${prefix}.email`]: read(node, 'email') ?? read(fallback, 'email'),
  });
  const prest = at(dps, 'prest'), toma = at(dps, 'toma'), interm = at(dps, 'interm'), dest = at(dps, 'IBSCBS', 'dest');
  const serv = at(dps, 'serv'), dpsValues = at(dps, 'valores'), tribMun = at(dpsValues, 'trib', 'tribMun'), tribFed = at(dpsValues, 'trib', 'tribFed');
  const pisCofins = at(tribFed, 'piscofins'), totals = at(inf, 'valores'), ibs = at(inf, 'IBSCBS'), ibsValues = at(ibs, 'valores'), ibsTotals = at(ibs, 'totCIBS');
  // D21: 1.02 (NT 009) tem CST e cClassTrib em trib e finNFSe em infDPS; 1.01 (NT 004) em trib/gIBSCBS e IBSCBS/finNFSe. Vale o caminho que existe no XML.
  const ibsTrib = at(dps, 'IBSCBS', 'valores', 'trib');
  const pisCofinsWithheld = read(pisCofins, 'tpRetPisCofins') === '1';
  const sum = (...v: Array<string | null>) => v.some(Boolean) ? v.reduce((t, x) => t + Number(x ?? 0), 0).toFixed(2) : null;
  const raw: Record<string, string | null> = {
    accessKey, number: read(inf, 'nNFSe'), competence: fmt.date(read(dps, 'dCompet')), processedAt: fmt.dateTime(read(inf, 'dhProc')),
    dpsNumber: read(dps, 'nDPS'), dpsSeries: read(dps, 'serie'), dpsIssuedAt: fmt.dateTime(read(dps, 'dhEmi')),
    issuerRole: describe('tpEmit', read(dps, 'tpEmit')), status: describe('cStat', read(inf, 'cStat')), purpose: describe('finNFSe', first(read(dps, 'finNFSe'), read(dps, 'IBSCBS', 'finNFSe'))),
    ...party('provider', prest, emit),
    'provider.simples': describe('opSimpNac', read(prest, 'regTrib', 'opSimpNac')), 'provider.simplesRegime': describe('regApTribSN', read(prest, 'regTrib', 'regApTribSN')),
    ...party('customer', toma), ...party('recipient', dest), ...party('intermediary', interm),
    'service.taxCode': join([fmt.taxCode(read(serv, 'cServ', 'cTribNac')), read(serv, 'cServ', 'cTribMun')]),
    'service.nbs': fmt.nbs(read(serv, 'cServ', 'cNBS')),
    'service.place': join([read(inf, 'xLocPrestacao'), read(serv, 'locPrest', 'cPaisPrestacao')]),
    'service.taxCodeDescription': read(inf, 'xTribMun') ?? read(inf, 'xTribNac'),
    'service.description': read(serv, 'cServ', 'xDescServ'),
    'municipal.taxation': describe('tribISSQN', read(tribMun, 'tribISSQN')),
    'municipal.incidence': join([read(inf, 'xLocIncid'), read(tribMun, 'cPaisResult')]),
    'municipal.specialRegime': describe('regEspTrib', read(prest, 'regTrib', 'regEspTrib')),
    'municipal.immunity': read(tribMun, 'tpImunidade'), 'municipal.suspension': read(tribMun, 'exigSusp', 'tpSusp'),
    'municipal.suspensionProcess': read(tribMun, 'exigSusp', 'nProcesso'), 'municipal.benefit': read(totals, 'tpBM'),
    'municipal.benefitAmount': fmt.money(read(totals, 'vCalcBM') ?? read(tribMun, 'BM', 'vRedBCBM')),
    'municipal.deductions': fmt.money(read(dpsValues, 'vDedRed', 'vDR') ?? read(totals, 'vCalcDR')),
    'municipal.unconditionalDiscount': fmt.money(read(dpsValues, 'vDescCondIncond', 'vDescIncond')),
    'municipal.base': fmt.money(read(totals, 'vBC')), 'municipal.rate': fmt.percent(read(totals, 'pAliqAplic')),
    'municipal.withholding': describe('tpRetISSQN', read(tribMun, 'tpRetISSQN')), 'municipal.amount': fmt.money(read(totals, 'vISSQN')),
    'federal.irrf': fmt.money(read(tribFed, 'vRetIRRF')), 'federal.cp': fmt.money(read(tribFed, 'vRetCP')),
    'federal.social': fmt.money(pisCofinsWithheld ? sum(read(tribFed, 'vRetCSLL'), read(pisCofins, 'vPis'), read(pisCofins, 'vCofins')) : read(tribFed, 'vRetCSLL')),
    'federal.pis': fmt.money(pisCofinsWithheld ? '0' : read(pisCofins, 'vPis')), 'federal.cofins': fmt.money(pisCofinsWithheld ? '0' : read(pisCofins, 'vCofins')),
    'federal.socialDescription': read(pisCofins, 'tpRetPisCofins'),
    'ibsCbs.cst': join([first(read(ibsTrib, 'CST'), read(ibsTrib, 'gIBSCBS', 'CST')), first(read(ibsTrib, 'cClassTrib'), read(ibsTrib, 'gIBSCBS', 'cClassTrib'))]),
    'ibsCbs.operation': join([read(dps, 'IBSCBS', 'cIndOp'), read(ibs, 'cLocalidadeIncid'), read(ibs, 'xLocalidadeIncid')]),
    'ibsCbs.exclusions': fmt.money(sum(read(dpsValues, 'vDescCondIncond', 'vDescIncond'), read(ibsValues, 'vCalcReeRepRes'), read(totals, 'vISSQN'), read(pisCofins, 'vPis'), read(pisCofins, 'vCofins'))),
    'ibsCbs.base': fmt.money(read(ibsValues, 'vBC')),
    'ibsCbs.rateReductions': join([fmt.percent(read(ibsValues, 'uf', 'pRedAliqUF')), fmt.percent(read(ibsValues, 'mun', 'pRedAliqMun')), fmt.percent(read(ibsValues, 'fed', 'pRedAliqCBS'))]),
    'ibsCbs.ibsRates': join([fmt.percent(read(ibsValues, 'uf', 'pIBSUF')), fmt.percent(read(ibsValues, 'mun', 'pIBSMun'))]),
    'ibsCbs.ibsMunEffective': fmt.percent(read(ibsValues, 'mun', 'pAliqEfetMun')), 'ibsCbs.ibsMunAmount': fmt.money(read(ibsTotals, 'gIBS', 'gIBSMunTot', 'vIBSMun')),
    'ibsCbs.ibsUfEffective': fmt.percent(read(ibsValues, 'uf', 'pAliqEfetUF')), 'ibsCbs.ibsUfAmount': fmt.money(read(ibsTotals, 'gIBS', 'gIBSUFTot', 'vIBSUF')),
    'ibsCbs.ibsTotal': fmt.money(read(ibsTotals, 'gIBS', 'vIBSTot')), 'ibsCbs.cbsRate': fmt.percent(read(ibsValues, 'fed', 'pCBS')),
    'ibsCbs.cbsEffective': fmt.percent(read(ibsValues, 'fed', 'pAliqEfetCBS')), 'ibsCbs.cbsAmount': fmt.money(read(ibsTotals, 'gCBS', 'vCBS')),
    'totals.service': fmt.money(read(dpsValues, 'vServPrest', 'vServ')), 'totals.unconditionalDiscount': fmt.money(read(dpsValues, 'vDescCondIncond', 'vDescIncond')),
    'totals.conditionalDiscount': fmt.money(read(dpsValues, 'vDescCondIncond', 'vDescCond')), 'totals.withheld': fmt.money(read(totals, 'vTotalRet')),
    'totals.net': fmt.money(read(totals, 'vLiq')), 'totals.ibsCbs': fmt.money(sum(read(ibsTotals, 'gIBS', 'vIBSTot'), read(ibsTotals, 'gCBS', 'vCBS'))),
    'totals.netPlusIbsCbs': fmt.money(read(ibsTotals, 'vTotNF')),
  };
  const fields = DANFSE_BLOCKS.flatMap(block => block.fields).filter(field => field.key !== 'complementary');
  const values = Object.fromEntries(fields.map(field => [field.key, truncate(raw[field.key] ?? DASH, field.maxChars)]));
  const notIdentified = (title: string) => `${title} NÃO IDENTIFICADO NA NFS-e`;
  const suppressed: Record<string, string> = {};
  if (!toma) suppressed.customer = notIdentified('TOMADOR/ADQUIRENTE DA OPERAÇÃO');
  if (!dest) suppressed.recipient = toma ? 'O DESTINATÁRIO É O PRÓPRIO TOMADOR/ADQUIRENTE DA OPERAÇÃO' : notIdentified('DESTINATÁRIO DA OPERAÇÃO');
  if (!interm) suppressed.intermediary = notIdentified('INTERMEDIÁRIO DA OPERAÇÃO');
  if (!tribMun || read(tribMun, 'tribISSQN') === '4') suppressed.municipal = 'TRIBUTAÇÃO MUNICIPAL (ISSQN) - OPERAÇÃO NÃO SUJEITA AO ISSQN';
  const totTrib = at(dpsValues, 'trib', 'totTrib');
  const amount = (group: string, f: (v: string | null) => string | null) => (['Fed', 'Est', 'Mun'] as const).map((sphere, i) => `${['Federais', 'Estaduais', 'Municipais'][i]}: ${f(read(totTrib, group, `${group}${sphere}`)) ?? DASH}`).join(' ; ');
  const totalsLine = `${DANFSE.totalsPrefix} ${at(totTrib, 'vTotTrib') ? amount('vTotTrib', fmt.money) : at(totTrib, 'pTotTrib') ? amount('pTotTrib', fmt.percent)
    : read(totTrib, 'pTotTribSN') ? `Simples Nacional: ${fmt.percent(read(totTrib, 'pTotTribSN'))}` : 'Federais: - ; Estaduais: - ; Municipais: -'}`;
  const extras = ([['Inf. Cont.', read(serv, 'infoCompl', 'xInfComp')], ['NFS-e Subst.', read(dps, 'subst', 'chSubstda')], ['Doc. Ref.', read(serv, 'infoCompl', 'docRef')],
    ['Cod. Obra', read(serv, 'obra', 'cObra')], ['Insc. Imob.', read(dps, 'IBSCBS', 'imovel', 'inscImobFisc')], ['Cod. Evt.', read(serv, 'atvEvento', 'idAtvEvt')],
    ['Doc. Tec.', read(serv, 'infoCompl', 'idDocTec')], ['Núm. Ped.', read(serv, 'infoCompl', 'xPed')], ['Item Ped.', read(serv, 'infoCompl', 'gItemPed', 'xItemPed')],
    ['Inf. A. T. Mun.', read(inf, 'xOutInf')]] as const).flatMap(([label, value]) => value ? [`${label}: ${value}`] : []).join(' | ');
  // Até 2.000 caracteres sem sacrificar a linha de totais, que é fixa (nota 10).
  const room = DANFSE.complementaryMax - totalsLine.length - 3;
  const complementary = extras ? `${truncate(extras, room)} | ${totalsLine}` : totalsLine;
  const tpAmb = read(dps, 'tpAmb');
  // Na NT, o campo MUNICÍPIO não é exibido quando o item do cTribNac é 99.
  const hideMunicipality = read(serv, 'cServ', 'cTribNac')?.slice(2, 4) === '99';
  return {
    accessKey, qrUrl: `${DANFSE.qrUrl}${accessKey}`, banner: tpAmb === '2' ? DANFSE.banner : null,
    watermark: document.status === 'CANCELLED' ? 'CANCELADA' : document.status === 'SUBSTITUTED' ? 'SUBSTITUÍDA' : null,
    municipality: hideMunicipality ? '' : truncate(`Município: ${join([read(inf, 'xLocEmi'), emitUf]) ?? DASH}`, MUNICIPALITY_MAX_CHARS + 'Município: '.length),
    generator: `Ambiente Gerador: ${describe('ambGer', read(inf, 'ambGer')) ?? DASH}`, environment: `Tipo de Ambiente: ${describe('tpAmb', tpAmb) ?? DASH}`,
    values, suppressed, complementary,
  };
}

/** Mede o texto em cm: altura do conteúdo na largura dada, com o rótulo (`labelPt`) e o respiro interno. Injetada para o layout ser testável. */
export type MeasureText = (text: string, widthCm: number, sizePt: number, labelPt: number) => number;

/**
 * Alturas verticais que dependem do conteúdo (NT 008, 2.3 e 2.4.5; as alturas da tabela são mínimas). Blocos suprimidos sobem os seguintes;
 * a Descrição do Serviço cresce até caber, limitada ao que Informações Complementares pode ceder sem ficar menor que o seu conteúdo.
 * Informações Complementares sempre termina em `bodyBottomCm`.
 */
export function danfseFlow(content: DanfseContent, measure: MeasureText) {
  const fields = DANFSE_BLOCKS.flatMap(block => block.fields);
  const description = fields.find(field => field.key === 'service.description')!;
  const complementary = fields.find(field => field.key === 'complementary')!;
  const suppressionLift = DANFSE_BLOCKS.reduce((total, block, index) => content.suppressed[block.key]
    ? total + (DANFSE_BLOCKS[index + 1].box[3] - block.box[3]) - DANFSE.suppressedHeightCm : total, 0);
  const descriptionNeeded = measure(content.values['service.description'], DANFSE.bodyWidthCm, DANFSE.contentPt, DANFSE.fieldLabelPt + 1);
  const complementaryNeeded = measure(content.complementary, DANFSE.bodyWidthCm, DANFSE.contentPt, 0);
  const room = complementary.box[0] + suppressionLift - complementaryNeeded;
  const descriptionExtra = Math.max(0, Math.min(descriptionNeeded - description.box[0], room));
  const complementaryTop = complementary.box[3] - suppressionLift + descriptionExtra;
  return { suppressionLift, descriptionNeeded, descriptionHeight: description.box[0] + descriptionExtra, descriptionExtra,
    complementaryNeeded, complementaryTop, complementaryHeight: DANFSE.bodyBottomCm - complementaryTop };
}

const CM = 72 / 2.54;
const FONT_REGULAR = fileURLToPath(new URL('./assets/fonts/LiberationSans-Regular.ttf', import.meta.url));
const FONT_BOLD = fileURLToPath(new URL('./assets/fonts/LiberationSans-Bold.ttf', import.meta.url));
const PAD = 1.5; // pt

function danfseDocument() {
  const pdf = new PDFDocument({ size: 'A4', margin: 0, autoFirstPage: false, info: { Title: 'DANFSe', Author: 'GestãoNF' } });
  pdf.registerFont('Sans', FONT_REGULAR);
  pdf.registerFont('Sans-Bold', FONT_BOLD);
  return pdf;
}

/** Medidor de texto com a fonte real do DANFSe (Liberation Sans). Usado pelo desenho e pelos testes de layout. */
export const measureWith = (pdf: Doc): MeasureText => (text, widthCm, size, labelPt) => {
  pdf.font('Sans').fontSize(size);
  return (pdf.heightOfString(text, { width: widthCm * CM - 2 * PAD }) + labelPt + 2 * PAD) / CM;
};
export const danfseMeasure = (): MeasureText => measureWith(danfseDocument());

/** Um DANFSe por nota, página única cada (NT 008, 2.2), desenhado só com dados do XML. */
export async function nfseDocumentPdf(documents: AuthorizedNfse[]): Promise<Buffer> {
  const contents = documents.map(danfseContent);
  const qrs = await Promise.all(contents.map(c => QRCode.toBuffer(c.qrUrl, { errorCorrectionLevel: 'M', margin: 0, width: 240 })));
  const pdf = danfseDocument();
  const chunks: Buffer[] = [];
  pdf.on('data', chunk => chunks.push(Buffer.from(chunk)));
  const done = new Promise<Buffer>((resolve, reject) => { pdf.on('end', () => resolve(Buffer.concat(chunks))); pdf.on('error', reject); });
  contents.forEach((content, i) => drawDanfse(pdf, content, qrs[i]));
  pdf.end();
  return done;
}

function drawDanfse(pdf: Doc, content: DanfseContent, qr: Buffer) {
  pdf.addPage({ size: 'A4', margin: 0 });
  const rect = ([h, w, x, y]: Box, dy = 0) => ({ x: x * CM, y: (y - dy) * CM, w: w * CM, h: h * CM });
  /** O Anexo I não traz moldura por campo: só o sombreamento (2.2.3) e as linhas divisórias dos blocos, desenhadas por `rule`. */
  const cell = (box: Box, dy = 0, shaded = false) => {
    const r = rect(box, dy);
    if (shaded) pdf.save().rect(r.x, r.y, r.w, r.h).fill(DANFSE.shade).restore();
    return r;
  };
  const rule = (y: number) => pdf.lineWidth(DANFSE.linePt).strokeColor('#000').moveTo(DANFSE.bodyLeftCm * CM, y * CM).lineTo((DANFSE.bodyLeftCm + DANFSE.bodyWidthCm) * CM, y * CM).stroke();
  const write = (text: string, r: { x: number; y: number; w: number; h: number }, size: number, bold = false, opts: { color?: string; align?: 'left' | 'center' | 'right'; dy?: number } = {}) =>
    pdf.font(bold ? 'Sans-Bold' : 'Sans').fontSize(size).fillColor(opts.color ?? '#000')
      .text(text, r.x + PAD, r.y + PAD + (opts.dy ?? 0), { width: r.w - 2 * PAD, height: Math.max(size, r.h - 2 * PAD - (opts.dy ?? 0)), ellipsis: true, align: opts.align ?? 'left' });

  // Marca d'água antes do conteúdo (fica por baixo): diagonal, ≥ 50 pt, cinza K35 (2.5.1 e 2.5.2).
  if (content.watermark) pdf.save().rotate(-45, { origin: [10.5 * CM, 14.85 * CM] }).font('Sans').fontSize(DANFSE.watermarkPt).fillColor(DANFSE.watermarkColor)
    .text(content.watermark, 0, 14.85 * CM - DANFSE.watermarkPt / 2, { width: 21 * CM, align: 'center' }).restore();

  // Cabeçalho (2.4.3).
  const H = DANFSE_HEADER;
  cell(H.frame, 0, true);
  const logo = rect(H.logo);
  pdf.image(NFSE_LOGO, logo.x, logo.y, { fit: [logo.w, logo.h] });
  const description = rect(H.description);
  write(DANFSE.headerTitle, description, DANFSE.headerTitlePt, true, { align: 'center' });
  write(DANFSE.headerSubtitle, description, DANFSE.headerTitlePt, true, { align: 'center', dy: 11 });
  if (content.banner) write(content.banner, description, DANFSE.headerTitlePt, true, { align: 'center', dy: 22, color: DANFSE.bannerColor });
  if (content.municipality) write(content.municipality, rect(H.municipality), DANFSE.municipalityPt);
  write(content.generator, rect(H.generator), DANFSE.environmentPt);
  write(content.environment, rect(H.environment), DANFSE.environmentPt);
  const code = rect(H.qr);
  pdf.image(qr, code.x, code.y, { width: code.w, height: code.h });
  // Três linhas de 6 pt (2.4.3) precisam de mais que os 0,68 cm mínimos da tabela; o quadro do QR termina antes do bloco seguinte.
  write(DANFSE.qrNote, rect([DANFSE_BLOCKS[1].box[3] - 0.05 - H.qrNote[3], H.qrNote[1], H.qrNote[2], H.qrNote[3]]), DANFSE.qrNotePt, false, { align: 'center' });

  // Blocos: um bloco suprimido (2.3) vira uma linha de 0,32 cm e os seguintes sobem; Informações Complementares cresce.
  // As alturas da tabela são mínimas: a Descrição do Serviço (até 1.300 caracteres) cresce até caber, empurrando os blocos seguintes
  // para baixo (como no Anexo I), e Informações Complementares cede o espaço (ver `danfseFlow`).
  const flow = danfseFlow(content, measureWith(pdf));
  const descriptionExtra = flow.descriptionExtra;
  let lift = 0;
  for (const [index, block] of DANFSE_BLOCKS.entries()) {
    const next = DANFSE_BLOCKS[index + 1];
    const blockHeight = next ? next.box[3] - block.box[3] : 0;
    const message = content.suppressed[block.key];
    if (index > 0) rule(block.box[3] - lift);
    if (message) {
      const r = cell([DANFSE.suppressedHeightCm, DANFSE.bodyWidthCm, DANFSE.bodyLeftCm, block.box[3]], lift, true);
      write(message, r, DANFSE.blockTitlePt, true);
      lift += blockHeight - DANFSE.suppressedHeightCm;
      continue;
    }
    if (block.title) write(block.title, cell(block.box, lift, true), DANFSE.blockTitlePt, true);
    for (const field of block.fields) {
      const grows = field.key === 'complementary';
      const box: Box = grows ? [flow.complementaryHeight, field.box[1], field.box[2], flow.complementaryTop]
        : field.key === 'service.description' ? [field.box[0] + descriptionExtra, field.box[1], field.box[2], field.box[3]] : field.box;
      const r = cell(box, grows ? 0 : lift, field.shaded);
      const value = grows ? content.complementary : content.values[field.key];
      if (field.label) {
        const labelPt = block.captionCaps || field.captionCaps ? DANFSE.identificationLabelPt : DANFSE.fieldLabelPt;
        write(field.label, r, labelPt, true);
        write(value, r, DANFSE.contentPt, false, { dy: labelPt + 1 });
      } else write(value, r, DANFSE.contentPt);
    }
    if (block.key === 'service') lift -= descriptionExtra;
  }
  // Borda da página: 1 pt em volta do corpo (2.2.3).
  pdf.lineWidth(DANFSE.borderPt).rect(DANFSE.bodyLeftCm * CM, DANFSE.bodyTopCm * CM, DANFSE.bodyWidthCm * CM, (DANFSE.bodyBottomCm - DANFSE.bodyTopCm) * CM).stroke();
}
