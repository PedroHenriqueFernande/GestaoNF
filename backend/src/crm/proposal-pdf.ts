import { fileURLToPath } from 'node:url';
import PDFDocument from 'pdfkit';
import sharp from 'sharp';
import { formatPhone, formatTaxId, taxIdLabel } from './proposal-format.js';

/**
 * PDF da proposta (orçamento) em folha A4 única: cabeçalho com o logo e os dados da empresa, cliente (com a OS no canto),
 * serviços e valores, e um rodapé discreto do GestãoNF. A tabela de serviços se adapta ao espaço: encurta as descrições,
 * depois as remove e, no limite, junta os últimos serviços numa linha "+ N serviços" com o valor somado (os totais não mudam).
 */

type Doc = InstanceType<typeof PDFDocument>;

export type ProposalPdfItem = { name: string; description: string | null; quantity: string; unitLabel: string;
  unitPrice: string; discountAmount: string; totalAmount: string };
export type ProposalPdfInput = {
  code: string; issuedAt: string; timezone: string; draft: boolean; workOrderNumber: string | null;
  issuer: { name: string; legalName: string | null; taxId: string | null; phone: string | null; email: string | null; address: string | null };
  recipient: { name: string; organization: string | null; taxId: string | null; email: string | null; phone: string | null };
  items: ProposalPdfItem[]; subtotalAmount: string; discountAmount: string; totalAmount: string;
  logo: PreparedLogo | null;
};
export type PreparedLogo = { png: Buffer; width: number; height: number; accent: string | null };

const FONT_REGULAR = fileURLToPath(new URL('../fiscal/assets/fonts/LiberationSans-Regular.ttf', import.meta.url));
const FONT_BOLD = fileURLToPath(new URL('../fiscal/assets/fonts/LiberationSans-Bold.ttf', import.meta.url));

const PAGE_W = 595.28, PAGE_H = 841.89, M = 44, CW = PAGE_W - 2 * M;
const FOOTER_TOP = PAGE_H - 46;
const INK = '#18232c', MUTED = '#5f6c76', FAINT = '#98a3ab', HAIRLINE = '#e3e8eb', RULE = '#c9d2d8', SURFACE = '#f4f6f8';
const DEFAULT_ACCENT = '#1f4b63';

const money = (v: string | number) => new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' }).format(Number(v));
const cents = (v: string) => Math.round(Number(v) * 100);
const quantity = (q: string, unit: string) => `${Number(q).toLocaleString('pt-BR', { maximumFractionDigits: 4 })} ${unit}`.trim();
const same = (a: string | null, b: string | null) => (a ?? '').trim().toLowerCase() === (b ?? '').trim().toLowerCase();

/** Converte o logo (WebP) para PNG sem a borda uniforme e tira dele a cor de destaque do documento. Falha devolve null. */
export async function prepareLogo(source: Buffer): Promise<PreparedLogo | null> {
  try {
    let base: Buffer;
    try { base = await sharp(source).trim({ threshold: 12 }).png().toBuffer(); } catch { base = await sharp(source).png().toBuffer(); }
    const png = await sharp(base).resize({ width: 720, height: 720, fit: 'inside', withoutEnlargement: true }).png().toBuffer();
    const { width, height } = await sharp(png).metadata();
    if (!width || !height) return null;
    const { data, info } = await sharp(png).resize(48, 48, { fit: 'inside' }).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
    return { png, width, height, accent: accentFromPixels(data, info.channels) };
  } catch {
    return null;
  }
}

/**
 * Cor de destaque a partir dos pixels RGBA do logo: o matiz saturado mais frequente, escurecido até ter contraste
 * de leitura (4,5:1) sobre o branco. Logo neutro (preto, cinza, branco) ou com pouca cor devolve null.
 */
export function accentFromPixels(data: Uint8Array, channels: number): string | null {
  const buckets = new Map<number, { r: number; g: number; b: number; n: number }>();
  let opaque = 0;
  for (let i = 0; i + 2 < data.length; i += channels) {
    if (channels === 4 && data[i + 3] < 160) continue;
    opaque++;
    const r = data[i], g = data[i + 1], b = data[i + 2];
    const max = Math.max(r, g, b), min = Math.min(r, g, b);
    if (max === 0 || (max - min) / max < 0.28 || max / 255 < 0.18 || min / 255 > 0.92) continue;
    const d = max - min;
    const hue = max === r ? ((g - b) / d + 6) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
    const key = Math.floor(hue * 2); // faixas de 30°
    const bucket = buckets.get(key) ?? { r: 0, g: 0, b: 0, n: 0 };
    bucket.r += r; bucket.g += g; bucket.b += b; bucket.n++;
    buckets.set(key, bucket);
  }
  const best = [...buckets.values()].sort((x, y) => y.n - x.n)[0];
  if (!best || best.n < Math.max(4, opaque * 0.04)) return null;
  let [r, g, b] = [best.r / best.n, best.g / best.n, best.b / best.n];
  const channel = (c: number) => { const s = c / 255; return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4; };
  const luminance = () => 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
  for (let i = 0; i < 24 && luminance() > 0.17; i++) { r *= 0.9; g *= 0.9; b *= 0.9; }
  return `#${[r, g, b].map(c => Math.round(c).toString(16).padStart(2, '0')).join('')}`;
}

export function renderProposalPdf(input: ProposalPdfInput): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const issued = new Date(input.issuedAt);
    const doc = new PDFDocument({ size: 'A4', margin: 0, autoFirstPage: true,
      info: { Title: `Orçamento ${input.code}`, Author: input.issuer.name, CreationDate: issued, ModDate: issued } });
    const chunks: Buffer[] = [];
    doc.on('data', (chunk: Buffer) => chunks.push(chunk));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
    try {
      doc.registerFont('Sans', FONT_REGULAR);
      doc.registerFont('Sans-Bold', FONT_BOLD);
      draw(doc, input);
      doc.end();
    } catch (error) { reject(error); }
  });
}

function draw(doc: Doc, input: ProposalPdfInput) {
  const accent = input.logo?.accent ?? DEFAULT_ACCENT;
  const t = text(doc);

  // 1. Cabeçalho: logo grande à esquerda; dados da empresa alinhados ao meio da altura do logo.
  let logoW = 0, logoH = 0;
  if (input.logo) {
    const scale = Math.min(168 / input.logo.width, 92 / input.logo.height);
    logoW = input.logo.width * scale; logoH = input.logo.height * scale;
  }
  const textX = M + (logoW ? logoW + 22 : 0), textW = M + CW - textX;
  // Data de emissão no canto superior direito, em contraponto ao nome da empresa.
  const issued = `Emitido em ${new Intl.DateTimeFormat('pt-BR', { timeZone: input.timezone, day: '2-digit', month: '2-digit', year: 'numeric' }).format(new Date(input.issuedAt))}`;
  doc.font('Sans').fontSize(8.8);
  const issuedW = doc.widthOfString(issued) + 2;
  const company = (y: number, paint: boolean) => {
    let h = t.block(input.issuer.name, textX, y, textW - issuedW - 16, { font: 'Sans-Bold', size: 17, color: INK, lines: 2, paint });
    if (paint) {
      t.block(issued, M + CW - issuedW, y + 6.4, issuedW, { size: 8.8, color: MUTED, lines: 1, align: 'right' });
      if (input.draft) t.block('RASCUNHO', M + CW - 120, y + 20, 120, { font: 'Sans-Bold', size: 7, color: '#b3261e', lines: 1, align: 'right', spacing: 1.2 });
    }
    if (input.issuer.legalName && !same(input.issuer.legalName, input.issuer.name))
      h += 1.5 + t.block(input.issuer.legalName, textX, y + h + 1.5, textW, { size: 8.4, color: MUTED, lines: 1, paint });
    const pairs: Pair[] = [];
    if (input.issuer.taxId) pairs.push([taxIdLabel(input.issuer.taxId), formatTaxId(input.issuer.taxId)!]);
    if (input.issuer.phone) pairs.push(['Telefone', formatPhone(input.issuer.phone)!]);
    if (input.issuer.email) pairs.push(['E-mail', input.issuer.email]);
    // Espaço inseparável antes do "·": a quebra cai depois dele, e a linha seguinte começa alinhada ao texto de cima.
    if (input.issuer.address) pairs.push(['Endereço', input.issuer.address.replace(/ · /g, ' · '), 2]);
    if (pairs.length) h += 8 + t.pairs(pairs, textX, y + h + 8, textW, paint);
    return h;
  };
  const companyH = company(0, false);
  const headerH = Math.max(logoH, companyH);
  if (input.logo) doc.image(input.logo.png, M, M + (headerH - logoH) / 2, { width: logoW, height: logoH });
  company(M + (headerH - companyH) / 2, true);

  // Filete que separa o cabeçalho do corpo.
  let y = M + headerH + 20;
  doc.save().moveTo(M, y).lineTo(M + CW, y).lineWidth(0.6).strokeColor(RULE).stroke().restore();
  doc.save().rect(M, y - 1.1, 58, 2.2).fill(accent).restore();
  y += 20;

  // 2. Cliente, com a OS no canto superior direito.
  y = clientCard(doc, t, input, accent, y) + 22;

  // 3. Serviços e 4. valores.
  t.eyebrow('Serviços', M, y, accent);
  y += 14;
  const totalsH = totalsHeight(input), gap = 18;
  const tableBottom = servicesTable(doc, t, input, y, FOOTER_TOP - 20 - totalsH - gap);
  totals(doc, t, input, accent, tableBottom + gap, totalsH);

  // Rodapé discreto do GestãoNF.
  doc.save().moveTo(M, FOOTER_TOP + 8).lineTo(M + CW, FOOTER_TOP + 8).lineWidth(0.5).strokeColor('#eef1f3').stroke().restore();
  t.block('Documento gerado com GestãoNF', M, FOOTER_TOP + 16, CW / 2, { size: 6.8, color: '#b4bcc2', lines: 1 });
  t.block(input.code, M + CW / 2, FOOTER_TOP + 16, CW / 2, { size: 6.8, color: '#b4bcc2', lines: 1, align: 'right' });

  if (input.draft) {
    doc.save().fillColor(INK).fillOpacity(0.055).font('Sans-Bold').fontSize(92)
      .translate(PAGE_W / 2, PAGE_H / 2).rotate(-Math.atan2(PAGE_H, PAGE_W) * 180 / Math.PI);
    const w = doc.widthOfString('RASCUNHO', { characterSpacing: 4 });
    doc.text('RASCUNHO', -w / 2, -34, { lineBreak: false, characterSpacing: 4 });
    doc.restore();
  }
}

type Pair = [label: string, value: string, lines?: number];
type BlockOptions = { font?: 'Sans' | 'Sans-Bold'; size: number; color: string; lines: number; align?: 'left' | 'right' | 'center'; spacing?: number; paint?: boolean };

/** Texto sempre em caixa de altura limitada (com reticências): nada transborda nem abre uma segunda página. */
function text(doc: Doc) {
  const lineHeight = (size: number) => size * 1.2;
  const height = (value: string, width: number, o: BlockOptions) => {
    doc.font(o.font ?? 'Sans').fontSize(o.size);
    const full = doc.heightOfString(value, { width, characterSpacing: o.spacing ?? 0, lineGap: 0 });
    return Math.min(full, lineHeight(o.size) * o.lines);
  };
  const block = (value: string, x: number, y: number, width: number, o: BlockOptions) => {
    const h = height(value, width, o);
    if (o.paint !== false) {
      doc.font(o.font ?? 'Sans').fontSize(o.size).fillColor(o.color)
        .text(value, x, y, { width, height: h + 0.5, ellipsis: true, align: o.align ?? 'left', characterSpacing: o.spacing ?? 0, lineGap: 0 });
    }
    return h;
  };
  const eyebrow = (label: string, x: number, y: number, color: string, paint = true) =>
    block(label.toUpperCase(), x, y, 200, { font: 'Sans-Bold', size: 7.2, color, lines: 1, spacing: 1.5, paint });
  /** Pares rótulo/valor em fluxo: lado a lado enquanto couberem; valor de várias linhas ocupa a linha toda. */
  const pairs = (list: Pair[], x: number, y: number, width: number, paint = true) => {
    const labelOpts: BlockOptions = { font: 'Sans-Bold', size: 6.4, color: FAINT, lines: 1, spacing: 0.8, paint };
    const valueOpts = (lines: number): BlockOptions => ({ size: 8.8, color: INK, lines, paint });
    let cx = x, cy = y, rowH = 0;
    const newline = () => { if (cx > x) { cy += rowH + 4; cx = x; rowH = 0; } };
    for (const [rawLabel, value, lines = 1] of list) {
      const label = rawLabel.toUpperCase();
      doc.font('Sans-Bold').fontSize(6.4);
      const lw = doc.widthOfString(label, { characterSpacing: 0.8 }) + 6;
      doc.font('Sans').fontSize(8.8);
      const vw = doc.widthOfString(value) + 1;
      if (lines > 1 || lw + vw > width) {
        newline();
        block(label, cx, cy + 1.9, lw, labelOpts);
        rowH = block(value, cx + lw, cy, width - lw, valueOpts(lines));
        cx = x + width; newline();
        continue;
      }
      if (cx + lw + vw > x + width) newline();
      block(label, cx, cy + 1.9, lw, labelOpts);
      rowH = Math.max(rowH, block(value, cx + lw, cy, vw, valueOpts(1)));
      cx += lw + vw + 18;
    }
    return cy + rowH - y;
  };
  return { block, height, eyebrow, pairs };
}
type TextKit = ReturnType<typeof text>;

function clientCard(doc: Doc, t: TextKit, input: ProposalPdfInput, accent: string, top: number) {
  const pad = 15, innerX = M + pad, innerW = CW - 2 * pad;
  // "OS-0021" e "OS 21" já trazem o prefixo: o selo mostra "OS 0021" e "OS 21", nunca "OS OS-0021".
  const os = input.workOrderNumber ? `OS ${input.workOrderNumber.replace(/^O\.?S\.?(?=[\s\-:#nNº°.]|\d|$)[\s\-:#nNº°.]*/i, '') || input.workOrderNumber}` : null;
  let tagW = 0;
  if (os) { doc.font('Sans-Bold').fontSize(8.6); tagW = Math.min(doc.widthOfString(os) + 18, innerW / 2); }
  const r = input.recipient;
  const pairs: Pair[] = [];
  if (r.phone) pairs.push(['Telefone', formatPhone(r.phone)!]);
  if (r.taxId) pairs.push([taxIdLabel(r.taxId), formatTaxId(r.taxId)!]);
  if (r.email) pairs.push(['E-mail', r.email]);
  const content = (y: number, paint: boolean) => {
    let h = t.eyebrow('Cliente', innerX, y, accent, paint) + 6;
    h += t.block(r.name, innerX, y + h, innerW - (tagW ? tagW + 12 : 0), { font: 'Sans-Bold', size: 13, color: INK, lines: 2, paint });
    if (r.organization && !same(r.organization, r.name)) h += 2 + t.block(r.organization, innerX, y + h + 2, innerW, { size: 9, color: MUTED, lines: 1, paint });
    if (pairs.length) h += 8 + t.pairs(pairs, innerX, y + h + 8, innerW, paint);
    return h;
  };
  const height = content(0, false) + 2 * pad;
  doc.save().roundedRect(M, top, CW, height, 6).fill(SURFACE).restore();
  content(top + pad, true);
  if (os) {
    const tagX = M + CW - pad - tagW, tagY = top + pad - 2;
    doc.save().roundedRect(tagX, tagY, tagW, 20, 4).lineWidth(0.9).fillAndStroke('#ffffff', accent).restore();
    t.block(os, tagX + 4, tagY + 5.6, tagW - 8, { font: 'Sans-Bold', size: 8.6, color: accent, lines: 1, align: 'center' });
  }
  return top + height;
}

type Tier = { nameLines: number; descLines: number; size: number; descSize: number; pad: number };
const TIERS: Tier[] = [
  { nameLines: 2, descLines: 3, size: 9.4, descSize: 8, pad: 7 },
  { nameLines: 1, descLines: 1, size: 9, descSize: 7.8, pad: 5.5 },
  { nameLines: 1, descLines: 0, size: 8.4, descSize: 0, pad: 3.6 },
];

/** Desenha a tabela até `bottom` e devolve onde ela terminou. */
function servicesTable(doc: Doc, t: TextKit, input: ProposalPdfInput, top: number, bottom: number) {
  const hasDiscount = input.items.some(i => cents(i.discountAmount) > 0);
  const cols = { qty: 54, unit: 76, disc: hasDiscount ? 72 : 0, total: 82 };
  const serviceW = CW - cols.qty - cols.unit - cols.disc - cols.total;
  const indexW = 20, nameW = serviceW - indexW - 12;
  const xQty = M + serviceW, xUnit = xQty + cols.qty, xDisc = xUnit + cols.unit, xTotal = xDisc + cols.disc;

  const head: BlockOptions = { font: 'Sans-Bold', size: 6.4, color: FAINT, lines: 1, spacing: 0.8 };
  t.block('SERVIÇO', M, top, serviceW, head);
  t.block('QTD.', xQty, top, cols.qty, { ...head, align: 'right' });
  t.block('VALOR UNIT.', xUnit, top, cols.unit, { ...head, align: 'right' });
  if (hasDiscount) t.block('DESCONTO', xDisc, top, cols.disc, { ...head, align: 'right' });
  t.block('TOTAL', xTotal, top, cols.total, { ...head, align: 'right' });
  const rowsTop = top + 13;
  doc.save().moveTo(M, rowsTop - 3).lineTo(M + CW, rowsTop - 3).lineWidth(0.7).strokeColor(RULE).stroke().restore();
  const available = bottom - rowsTop;

  const rowHeight = (item: ProposalPdfItem, tier: Tier) => {
    let h = t.height(item.name, nameW, { font: 'Sans-Bold', size: tier.size, color: INK, lines: tier.nameLines });
    if (tier.descLines && item.description?.trim()) h += 2 + t.height(item.description.trim(), nameW, { size: tier.descSize, color: MUTED, lines: tier.descLines });
    return h + 2 * tier.pad;
  };
  let tier = TIERS[0], shown = input.items.length;
  for (const candidate of TIERS) {
    tier = candidate;
    if (input.items.reduce((sum, item) => sum + rowHeight(item, candidate), 0) <= available) break;
  }
  const heights = input.items.map(item => rowHeight(item, tier));
  if (heights.reduce((a, b) => a + b, 0) > available) {
    const summaryH = tier.size * 1.2 + 2 * tier.pad;
    let used = 0; shown = 0;
    while (shown < heights.length && used + heights[shown] + summaryH <= available) used += heights[shown++];
  }

  let y = rowsTop;
  const numberCell = (value: string, x: number, w: number, color = INK, font: 'Sans' | 'Sans-Bold' = 'Sans') =>
    t.block(value, x, y + tier.pad, w, { font, size: tier.size, color, lines: 1, align: 'right' });
  const separator = (at: number) => doc.save().moveTo(M, at).lineTo(M + CW, at).lineWidth(0.5).strokeColor(HAIRLINE).stroke().restore();
  input.items.slice(0, shown).forEach((item, i) => {
    t.block(String(i + 1).padStart(2, '0'), M, y + tier.pad + (tier.size - 7.4) * 0.55, indexW, { font: 'Sans-Bold', size: 7.4, color: FAINT, lines: 1 });
    const nameH = t.block(item.name, M + indexW, y + tier.pad, nameW, { font: 'Sans-Bold', size: tier.size, color: INK, lines: tier.nameLines });
    if (tier.descLines && item.description?.trim())
      t.block(item.description.trim(), M + indexW, y + tier.pad + nameH + 2, nameW, { size: tier.descSize, color: MUTED, lines: tier.descLines });
    numberCell(quantity(item.quantity, item.unitLabel), xQty, cols.qty, MUTED);
    numberCell(money(item.unitPrice), xUnit, cols.unit, MUTED);
    if (hasDiscount) numberCell(cents(item.discountAmount) > 0 ? `− ${money(item.discountAmount)}` : '—', xDisc, cols.disc, MUTED);
    numberCell(money(item.totalAmount), xTotal, cols.total, INK, 'Sans-Bold');
    y += heights[i];
    separator(y);
  });
  const rest = input.items.slice(shown);
  if (rest.length) {
    const sum = rest.reduce((total, item) => total + cents(item.totalAmount), 0) / 100;
    t.block(`+ ${rest.length} ${rest.length === 1 ? 'outro serviço' : 'outros serviços'}`, M + indexW, y + tier.pad, serviceW - indexW,
      { size: tier.size, color: MUTED, lines: 1 });
    numberCell(money(sum), xTotal, cols.total, INK, 'Sans-Bold');
    y += tier.size * 1.2 + 2 * tier.pad;
    separator(y);
  }
  return y;
}

const TOTALS_PAD = 14, TOTALS_ROW = 15;
const totalsHeight = (input: ProposalPdfInput) => 2 * TOTALS_PAD + TOTALS_ROW * (cents(input.discountAmount) > 0 ? 2 : 1) + 12 + 22;

function totals(doc: Doc, t: TextKit, input: ProposalPdfInput, accent: string, top: number, height: number) {
  const panelW = 250, panelX = M + CW - panelW, pad = TOTALS_PAD;
  t.eyebrow('Valores', M, top + pad, accent);
  t.block('Valores em reais (R$).', M, top + pad + 13, panelX - M - 20, { size: 8, color: FAINT, lines: 1 });
  doc.save().roundedRect(panelX, top, panelW, height, 6).fill(SURFACE).restore();
  const labelX = panelX + pad, w = panelW - 2 * pad;
  let y = top + pad;
  const row = (label: string, value: string) => {
    t.block(label, labelX, y, w / 2, { size: 8.8, color: MUTED, lines: 1 });
    t.block(value, labelX + w / 2, y, w / 2, { size: 8.8, color: INK, lines: 1, align: 'right' });
    y += TOTALS_ROW;
  };
  row('Subtotal', money(input.subtotalAmount));
  if (cents(input.discountAmount) > 0) row('Descontos', `− ${money(input.discountAmount)}`);
  doc.save().moveTo(labelX, y + 1).lineTo(labelX + w, y + 1).lineWidth(0.6).strokeColor(RULE).stroke().restore();
  y += 12;
  t.block('TOTAL', labelX, y + 7, w / 2, { font: 'Sans-Bold', size: 7.6, color: INK, lines: 1, spacing: 1.4 });
  t.block(money(input.totalAmount), labelX + w * 0.3, y, w * 0.7, { font: 'Sans-Bold', size: 18, color: accent, lines: 1, align: 'right' });
}
