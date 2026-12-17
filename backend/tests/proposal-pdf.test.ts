import { describe, expect, it } from 'vitest';
import sharp from 'sharp';
import { accentFromPixels, prepareLogo, renderProposalPdf, type ProposalPdfInput } from '../src/crm/proposal-pdf.js';
import { formatAddress, formatPhone, formatTaxId } from '../src/crm/proposal-format.js';

const pages = (pdf: Buffer) => (pdf.toString('latin1').match(/\/Type\s*\/Page(?!s)/g) ?? []).length;

const base: ProposalPdfInput = {
  code: 'P-000042', issuedAt: '2026-12-17T15:00:00.000Z', timezone: 'America/Sao_Paulo', draft: false, workOrderNumber: 'OS-0021', logo: null,
  issuer: { name: 'Empresa', legalName: 'Empresa LTDA', taxId: '12345678000190', phone: '11988887777', email: 'contato@empresa.test', address: 'Rua A, 1 · São Paulo/SP' },
  recipient: { name: 'Cliente', organization: null, taxId: '52998224725', email: null, phone: '1133334444' },
  items: [{ name: 'Serviço', description: 'Descrição', quantity: '1', unitLabel: 'UN', unitPrice: '100.00', discountAmount: '0.00', totalAmount: '100.00' }],
  subtotalAmount: '100.00', discountAmount: '0.00', totalAmount: '100.00',
};

describe('PDF da proposta', () => {
  it('sai numa folha só, mesmo com 100 serviços de nome e descrição longos e rascunho', async () => {
    const items = Array.from({ length: 100 }, (_, i) => ({ ...base.items[0], name: `Serviço ${i + 1} ${'nome longo '.repeat(20)}`, description: 'texto '.repeat(400) }));
    const long = 'x'.repeat(200);
    const pdf = await renderProposalPdf({ ...base, draft: true, items, workOrderNumber: '9'.repeat(40),
      issuer: { ...base.issuer, name: long, legalName: long, address: long }, recipient: { ...base.recipient, name: long, organization: long, email: `${'a'.repeat(240)}@b.c` } });
    expect(pdf.subarray(0, 5).toString()).toBe('%PDF-');
    expect(pages(pdf)).toBe(1);
  });

  it('com logo: converte o WebP, mede e tira a cor de destaque', async () => {
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="400" height="200"><rect width="400" height="200" fill="white"/><rect x="40" y="40" width="320" height="120" fill="#1e88e5"/></svg>';
    const logo = await prepareLogo(await sharp(Buffer.from(svg)).webp().toBuffer());
    expect(logo).not.toBeNull();
    expect(logo!.width / logo!.height).toBeCloseTo(320 / 120, 1); // borda branca recortada
    expect(logo!.accent).toMatch(/^#[0-9a-f]{6}$/);
    expect(pages(await renderProposalPdf({ ...base, logo }))).toBe(1);
  });

  it('logo inválido não impede o PDF', async () => {
    expect(await prepareLogo(Buffer.from('não é imagem'))).toBeNull();
  });

  it('cor de destaque: logo neutro não tem; cor clara é escurecida para leitura', () => {
    const pixels = (rgb: [number, number, number], n = 100) => Uint8Array.from(Array.from({ length: n }, () => [...rgb, 255]).flat());
    expect(accentFromPixels(pixels([40, 40, 40]), 4)).toBeNull();
    expect(accentFromPixels(pixels([255, 255, 255]), 4)).toBeNull();
    const accent = accentFromPixels(pixels([255, 220, 0]), 4)!;
    const [r, g, b] = [1, 3, 5].map(i => parseInt(accent.slice(i, i + 2), 16) / 255).map(s => (s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4));
    expect(0.2126 * r + 0.7152 * g + 0.0722 * b).toBeLessThanOrEqual(0.17);
  });

  it('formata endereço, telefone e documento', () => {
    expect(formatAddress({ street: 'Rua A', number: '10', complement: null, district: 'Centro', cityName: 'Campinas', stateCode: 'SP', postalCode: '13010000' }))
      .toBe('Rua A, 10 · Centro · Campinas/SP · CEP 13010-000');
    expect(formatAddress({ street: null, number: null, complement: null, district: null, cityName: null, stateCode: null, postalCode: null })).toBeNull();
    expect(formatPhone('5511988887777')).toBe('(11) 98888-7777');
    expect(formatPhone('1133334444')).toBe('(11) 3333-4444');
    expect(formatPhone('+1 555 0100')).toBe('+1 555 0100');
    expect(formatTaxId('52998224725')).toBe('529.982.247-25');
    expect(formatTaxId('12ABC34501DE35')).toBe('12.ABC.345/01DE-35');
  });
});
