import { describe, expect, it } from 'vitest';
import { ANNEX_IV_ACTIVITY, checkWithholding, inssDescriptionLine, percentOfCents, rateE4 } from '../src/fiscal/nfse-withholding.js';

const pj = { kind: 'PJ', taxId: '11222333000181', addressComplete: true };
type Input = Parameters<typeof checkWithholding>[0];
const baseInput = (over: Partial<Input> = {}): Input => ({
  serviceName: 'Vigilância', simplesOption: '3', simplesActivityCode: '14', nationalTaxCode: '110201',
  grossAmount: '1000.00', discountAmount: '0.00',
  tax: { issRatePercent: '2.5000', inssRatePercent: null, issWithholdingSuggestion: true },
  sale: { inssRatePercentOverride: null, inssMaterialsAmount: '0.00', inssEquipmentAmount: '0.00', inssHospitalCleaning: false, inssContractItemized: false },
  customer: pj, ...over,
});
const base = (over: Partial<Input> = {}) => checkWithholding(baseInput(over));
const found = (r: ReturnType<typeof checkWithholding>) => r.findings.map(f => `${f.target}:${f.code}:${f.message}`);

describe('aritmética', () => {
  it('rateE4 aceita 2.5, 2.5000 e 11', () => { expect(rateE4('2.5')).toBe(25000n); expect(rateE4('2.5000')).toBe(25000n); expect(rateE4('11')).toBe(110000n); });
  it('percentual com metade para cima', () => { expect(percentOfCents(100001n, '2.5')).toBe(2500n); expect(percentOfCents(100020n, '2.5')).toBe(2501n); });
});
describe('ISS retido (RN4, D3)', () => {
  it('2,50% sobre R$ 1.000,00', () => expect(base()).toEqual({ findings: [], withholding: { issRatePercent: '2.50', inss: null },
    estimate: { inssAmount: '0.00', issAmount: '25.00', estimatedNet: '975.00' } }));
  it('desconto incondicionado sai da base do ISS', () => expect(base({ discountAmount: '100.00' }).estimate).toEqual({ inssAmount: '0.00', issAmount: '22.50', estimatedNet: '877.50' }));
  it('5,00 passa; 5,01, 0, nulo e 2,125 caem em ISS_RATE_REQUIRED', () => {
    expect(base({ tax: { issRatePercent: '5.0000', inssRatePercent: null, issWithholdingSuggestion: true } }).findings).toEqual([]);
    for (const issRatePercent of ['5.0100', '0.0000', null, '2.1250'])
      expect(found(base({ tax: { issRatePercent, inssRatePercent: null, issWithholdingSuggestion: true } }))).toEqual([
        'service:ISS_RATE_REQUIRED:Informe o ISS (%) no controle tributário de Vigilância, entre 0,01% e 5,00%. Ele vai na nota como alíquota do ISS retido.']);
  });
  it('sem retenção nenhuma: nada', () => expect(base({ tax: { issRatePercent: '2.0000', inssRatePercent: null, issWithholdingSuggestion: false } })).toEqual({ findings: [], withholding: null, estimate: null }));
});
describe('MEI (RN3)', () => {
  it('retenção em MEI barra só com WITHHOLDING_MEI', () => expect(found(base({ simplesOption: '2' }))).toEqual([
    'service:WITHHOLDING_MEI:Notas de MEI não podem ter retenção de ISS nem de INSS. Revise o controle tributário de Vigilância.']));
});
describe('tomador (RN8, D6)', () => {
  const msg = 'customer:WITHHOLDING_CUSTOMER_REQUIRED:Para reter ISS ou INSS, o cliente precisa ser pessoa jurídica com CNPJ e endereço completo. Revise o cadastro do cliente ou o controle tributário de Vigilância.';
  it('PF, sem CNPJ ou sem endereço', () => {
    expect(found(base({ customer: { kind: 'PF', taxId: '52998224725', addressComplete: true } }))).toEqual([msg]);
    expect(found(base({ customer: { kind: 'PJ', taxId: null, addressComplete: true } }))).toEqual([msg]);
    expect(found(base({ customer: { ...pj, addressComplete: false } }))).toEqual([msg]);
  });
});

const inss = (over = {}, tax: Input['tax'] = { issRatePercent: '2.5000', inssRatePercent: '11.0000', issWithholdingSuggestion: true }) =>
  base({ tax, sale: { inssRatePercentOverride: null, inssMaterialsAmount: '100.00', inssEquipmentAmount: '50.00', inssHospitalCleaning: false, inssContractItemized: false, ...over } });
describe('INSS (D4, D5)', () => {
  it('11% sobre 1.000,00 menos 100,00 menos 50,00', () => {
    const r = inss();
    expect(r.withholding?.inss).toMatchObject({ ratePercent: '11.0000', grossBase: '1000.00', materials: '100.00', equipment: '50.00', base: '850.00', amount: '93.50' });
    expect(r.estimate).toEqual({ inssAmount: '93.50', issAmount: '25.00', estimatedNet: '881.50' });
  });
  it('override da venda vence o controle; 0 desliga o INSS só nesta venda', () => {
    expect(inss({ inssRatePercentOverride: '3.5000' }).withholding?.inss?.amount).toBe('29.75');
    expect(inss({ inssRatePercentOverride: '0.0000' }).withholding).toEqual({ issRatePercent: '2.50', inss: null });
  });
  it('INSS fora da categoria 14 (RN5)', () => expect(found(base({ simplesActivityCode: '07', tax: { issRatePercent: null, inssRatePercent: '11.0000', issWithholdingSuggestion: false } }))).toEqual([
    'service:INSS_RETENTION_ANNEX_IV_ONLY:A retenção de INSS só se aplica a serviços do Anexo IV (categoria 14). Zere o INSS de Vigilância no controle tributário ou na venda.']));
  it('valor zero: 0,0001% de R$ 1.000,00 arredonda para 0 (RN7)', () => expect(found(inss({ inssRatePercentOverride: '0.0001', inssMaterialsAmount: '0.00', inssEquipmentAmount: '0.00' })).map(f => f.split(':')[1])).toContain('INSS_AMOUNT_INVALID'));
  it('valor igual ao do serviço também é inválido: base zerada pelas deduções', () => expect(found(inss({ inssMaterialsAmount: '500.00', inssEquipmentAmount: '500.00', inssContractItemized: true })).map(f => f.split(':')[1])).toEqual(['INSS_AMOUNT_INVALID']));
  it('linha da descrição (D8)', () => expect(inssDescriptionLine(inss().withholding!.inss!)).toBe(
    'Retenção para a Previdência Social (11%): R$ 93,50, sobre a base de R$ 850,00. Valor do serviço: R$ 1.000,00. Materiais: R$ 100,00. Equipamentos: R$ 50,00.'));
  it('RN5a: INSS acima de 11% (revisão antiga do controle) barra com o texto exato e não calcula o INSS', () => {
    const above = 'service:INSS_RATE_ABOVE_LIMIT:O INSS (%) de Vigilância passa de 11%. A retenção de INSS na cessão de mão de obra é de 11%, e os adicionais de aposentadoria especial não são atendidos pelo GestãoNF. Ajuste o controle tributário ou o percentual na venda.';
    const old = base({ tax: { issRatePercent: null, inssRatePercent: '15.0000', issWithholdingSuggestion: false } });
    expect(found(old)).toEqual([above]);
    expect(old.withholding).toBeNull();
    expect(found(inss({ inssRatePercentOverride: '11.0001' }, { issRatePercent: null, inssRatePercent: '11.0000', issWithholdingSuggestion: false }))).toEqual([above]);
    expect(inss({ inssRatePercentOverride: '11.0000' }).findings).toEqual([]);
  });
  it('a categoria 14 é a constante exportada', () => expect(ANNEX_IV_ACTIVITY).toBe('14'));
});

const floorInput = (nationalTaxCode: string, materials: string, hospital = false, itemized = false): Partial<Input> => ({
  serviceName: 'Limpeza', nationalTaxCode,
  tax: { issRatePercent: null, inssRatePercent: '11.0000', issWithholdingSuggestion: false },
  sale: { inssRatePercentOverride: null, inssMaterialsAmount: materials, inssEquipmentAmount: '0.00', inssHospitalCleaning: hospital, inssContractItemized: itemized },
});
const floor = (...args: Parameters<typeof floorInput>) => base(floorInput(...args));
const below = (p: number, s = 'Limpeza') => `sale:INSS_BASE_BELOW_MINIMUM:A base da retenção de INSS de ${s} ficou abaixo do mínimo de ${p}% do valor do serviço, exigido pela Receita quando os valores de materiais e equipamentos não estão discriminados no contrato. Reduza esses valores ou marque que eles estão discriminados no contrato.`;
describe('piso da base (RN6)', () => {
  it('07.10: 80%', () => { expect(floor('071002', '200.00').findings).toEqual([]); expect(found(floor('071002', '200.01'))).toEqual([below(80)]); });
  it('07.10 hospitalar: 65%', () => { expect(floor('071002', '350.00', true).findings).toEqual([]); expect(found(floor('071002', '350.01', true))).toEqual([below(65)]); });
  it('demais: 50%', () => { expect(floor('110201', '500.00').findings).toEqual([]); expect(found(floor('110201', '500.01'))).toEqual([below(50)]); });
  it('o piso usa o valor do serviço menos o desconto incondicionado (D5, P-2)', () => expect(found(base({ ...floorInput('110201', '450.01'), discountAmount: '100.00' }))).toEqual([below(50)]));
  it('abaixo do piso não acumula INSS_AMOUNT_INVALID', () => expect(found(floor('071002', '1000.00'))).toEqual([below(80)]));
  it('o snapshot guarda o piso aplicado', () => expect(floor('071002', '100.00').withholding?.inss?.floorPercent).toBe('80'));
  it('sem materiais nem equipamentos não há piso', () => expect(floor('071002', '0.00').withholding?.inss?.floorPercent).toBe('0'));
  it('discriminado no contrato (art. 116): sem piso', () => {
    const r = floor('071002', '900.00', false, true);
    expect(r.findings).toEqual([]);
    expect(r.withholding?.inss).toMatchObject({ base: '100.00', amount: '11.00', floorPercent: '0', contractItemized: true });
  });
  it('discriminado no contrato ignora a limpeza hospitalar', () => expect(floor('071002', '900.00', true, true).findings).toEqual([]));
  it('o piso conta equipamentos junto com materiais', () => {
    const input = floorInput('110201', '300.00');
    expect(found(base({ ...input, sale: { ...input.sale!, inssEquipmentAmount: '200.01' } }))).toEqual([below(50)]);
  });
});
