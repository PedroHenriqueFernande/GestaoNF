import { readFileSync } from 'node:fs';
import PDFDocument from 'pdfkit';
import type { Document as XmlDocument, Element as XmlElement } from '@xmldom/xmldom';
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
      header('DANFSe v2.0', 'Documento Auxiliar da NFS-e', [`Município: ${shown(preview.issuer.cityName)}`, `Ambiente da série: ${environment}`], 'NFS-e sem validade jurídica');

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
      fields([['Tributação prevista', 'Operação sujeita ao ISSQN'], ['Retenção do ISSQN', group.issWithholding ? 'Revisão necessária' : 'Não retido'], ['ISSQN apurado', 'Apurado na autorização']]);
      section('Tributação federal e IBS/CBS');
      note('Campos calculados e autorizados pelo ambiente nacional serão apresentados no documento fiscal emitido.');
      section('Valor total da NFS-e · prévia');
      fields([['Valor da operação / serviço', money(group.grossAmount)], ['Desconto', money(group.discountAmount)], ['Valor previsto', money(group.totalAmount)]]);
      section('Informações complementares');
      note(`Pedido #${preview.orderCode}. ${preview.input.simplesTotalTaxPercent ? `Total aproximado de tributos informado: ${preview.input.simplesTotalTaxPercent}%.` : 'Total aproximado de tributos ainda não informado.'} Os valores fiscais definitivos dependem da autorização.`);
      ensure(30);
      pdf.fillColor('#68777f').font('Helvetica').fontSize(7).text(`Prévia ${index + 1} de ${preview.groups.length} · Gerada em ${new Date(preview.generatedAt).toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' })} · Nenhuma NFS-e foi emitida`, left, pdf.y + 9, { width });
    }
  });
}

export type AuthorizedNfse = { officialXml: string; status: 'AUTHORIZED' | 'CANCELLED' | 'SUBSTITUTED'; orderCode: string };

const NS = 'http://www.sped.fazenda.gov.br/nfse';
const SIMPLES: Record<string, string> = { '1': 'Não optante', '2': 'MEI / SIMEI', '3': 'ME/EPP no Simples Nacional' };
const ISS_RETENTION: Record<string, string> = { '1': 'Não retido', '2': 'Retido pelo tomador', '3': 'Retido pelo intermediário' };
const ISS_TAXATION: Record<string, string> = { '1': 'Operação tributável', '2': 'Imunidade', '3': 'Exportação de serviço', '4': 'Não incidência' };
const timestamp = (value: string | null) => value ? new Date(value).toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' }) : null;
const taxId = (value: string | null) => !value ? null : value.length === 14 ? value.replace(/^(.{2})(.{3})(.{3})(.{4})(.{2})$/, '$1.$2.$3/$4-$5') : value.length === 11 ? value.replace(/^(\d{3})(\d{3})(\d{3})(\d{2})$/, '$1.$2.$3-$4') : value;

/**
 * DANFSe das notas autorizadas da venda, montado a partir do XML oficial devolvido pela SEFIN (fonte única dos dados).
 * Uma página por nota. Notas de homologação levam a marca d'água HOMOLOGAÇÃO; canceladas e substituídas, a faixa correspondente.
 */
export function nfseDocumentPdf(documents: AuthorizedNfse[]): Promise<Buffer> {
  return render(`NFS-e — pedido ${documents[0]?.orderCode ?? ''}`, (doc, watermark) => {
    const { pdf, width, left, ensure, section, fields, note, header } = layout(doc);
    for (const [index, document] of documents.entries()) {
      if (index) pdf.addPage();
      const xml = parseFiscalXml(document.officialXml);
      const first = (scope: XmlElement | XmlDocument, name: string): XmlElement | undefined => scope.getElementsByTagNameNS(NS, name)[0] ?? undefined;
      const value = (scope: XmlElement | XmlDocument | undefined, name: string) => scope ? first(scope, name)?.textContent?.trim() || null : null;
      const inf = first(xml, 'infNFSe');
      const dps = inf && first(inf, 'infDPS');
      if (!inf || !dps) throw new Error('XML oficial da NFS-e sem infNFSe/infDPS.');
      const emit = first(inf, 'emit');
      const toma = first(dps, 'toma');
      const serv = first(dps, 'serv');
      // Os totais apurados ficam em infNFSe/valores (filho direto); a DPS tem outro "valores" mais abaixo.
      const totals = Array.from(inf.childNodes).find((node): node is XmlElement => node.nodeType === 1 && (node as XmlElement).localName === 'valores' && (node as XmlElement).namespaceURI === NS);
      const homologation = value(dps, 'tpAmb') === '2';
      const accessKey = inf.getAttribute('Id')?.replace(/^NFS/, '') ?? '';

      watermark(homologation ? 'HOMOLOGAÇÃO' : null);
      if (document.status !== 'AUTHORIZED') {
        pdf.fillColor('#9e3024').font('Helvetica-Bold').fontSize(9).text(document.status === 'CANCELLED' ? 'NFS-e CANCELADA' : 'NFS-e SUBSTITUÍDA', left, pdf.y);
        pdf.moveDown(.7);
      }
      header('DANFSe', 'Documento Auxiliar da NFS-e', [`Município de emissão: ${shown(value(inf, 'xLocEmi'))}`, `Ambiente: ${homologation ? 'Homologação' : 'Produção'}`]);

      section('Identificação da NFS-e');
      fields([
        ['Número da NFS-e', value(inf, 'nNFSe')], ['Competência', value(dps, 'dCompet') && date(value(dps, 'dCompet')!)], ['Data/hora da autorização', timestamp(value(inf, 'dhProc'))],
        ['Série / número da DPS', [value(dps, 'serie'), value(dps, 'nDPS')].filter(Boolean).join(' / ')], ['Data/hora de emissão da DPS', timestamp(value(dps, 'dhEmi'))],
        ['Situação', document.status === 'CANCELLED' ? 'Cancelada' : document.status === 'SUBSTITUTED' ? 'Substituída' : 'Autorizada'],
      ]);
      fields([['Chave de acesso', accessKey]], 1);

      section('Prestador do serviço');
      const emitAddress = emit && first(emit, 'enderNac');
      fields([
        ['Nome / nome empresarial', value(emit, 'xNome')], ['CPF / CNPJ', taxId(value(emit, 'CNPJ') ?? value(emit, 'CPF'))], ['Inscrição municipal', value(emit, 'IM')],
        ['Endereço', [value(emitAddress, 'xLgr'), value(emitAddress, 'nro'), value(emitAddress, 'xBairro')].filter(Boolean).join(', ')],
        ['UF / CEP', [value(emitAddress, 'UF'), value(emitAddress, 'CEP')].filter(Boolean).join(' / ')], ['Simples Nacional', SIMPLES[value(dps, 'opSimpNac') ?? ''] ?? null],
        ['E-mail', value(emit, 'email')?.toLowerCase()], ['Telefone', value(emit, 'fone')],
      ]);

      section('Tomador do serviço');
      const tomaAddress = toma && first(toma, 'end');
      fields([
        ['Nome / nome empresarial', value(toma, 'xNome')], ['CPF / CNPJ', taxId(value(toma, 'CNPJ') ?? value(toma, 'CPF'))], ['E-mail', value(toma, 'email')],
        ['Endereço', [value(tomaAddress, 'xLgr'), value(tomaAddress, 'nro'), value(tomaAddress, 'xBairro')].filter(Boolean).join(', ')],
        ['Código IBGE / CEP', [value(tomaAddress, 'cMun'), value(tomaAddress, 'CEP')].filter(Boolean).join(' / ')],
      ]);

      section('Serviço prestado');
      fields([
        ['Código de tributação nacional', [value(serv, 'cTribNac'), value(inf, 'xTribNac')].filter(Boolean).join(' · ')], ['Código NBS', value(serv, 'cNBS')], ['Código municipal', value(serv, 'cTribMun')],
        ['Local da prestação', value(inf, 'xLocPrestacao')], ['Município de incidência', value(inf, 'xLocIncid')],
      ]);
      note(`Descrição do serviço\n${value(serv, 'xDescServ') ?? '—'}`, 40);

      section('Tributação municipal (ISSQN)');
      // Base, alíquota e retenção só existem quando a SEFIN apura o ISSQN (o MEI recolhe pelo DAS e não tem esses campos).
      const vBC = value(totals, 'vBC'), rate = value(totals, 'pAliqAplic'), retained = value(totals, 'vTotalRet'), iss = value(totals, 'vISSQN');
      fields([
        ['Tributação do ISSQN', ISS_TAXATION[value(dps, 'tribISSQN') ?? ''] ?? value(dps, 'tribISSQN')], ['Retenção do ISSQN', ISS_RETENTION[value(dps, 'tpRetISSQN') ?? ''] ?? value(dps, 'tpRetISSQN')],
        ['ISSQN apurado', iss ? money(iss) : value(dps, 'opSimpNac') === '2' ? 'Recolhido no DAS (MEI)' : null],
        ...(vBC ? [['Base de cálculo', money(vBC)] as Field] : []), ...(rate ? [['Alíquota aplicada', `${rate}%`] as Field] : []), ...(retained ? [['Total retido', money(retained)] as Field] : []),
      ]);

      section('Valor total da NFS-e');
      fields([
        ['Valor do serviço', value(dps, 'vServ') && money(value(dps, 'vServ')!)], ['Desconto incondicionado', money(value(dps, 'vDescIncond') ?? '0')],
        ['Valor líquido da NFS-e', value(totals, 'vLiq') && money(value(totals, 'vLiq')!)],
      ]);

      section('Informações complementares');
      note(`Pedido #${document.orderCode}. A autenticidade desta NFS-e pode ser consultada no Portal Nacional da NFS-e (www.nfse.gov.br/consultapublica) com a chave de acesso acima.`);
      ensure(30);
      pdf.fillColor('#68777f').font('Helvetica').fontSize(7).text(`Nota ${index + 1} de ${documents.length} · DANFSe gerado pelo GestãoNF a partir do XML oficial autorizado`, left, pdf.y + 9, { width });
    }
  });
}
