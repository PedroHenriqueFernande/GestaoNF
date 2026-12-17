import { amount, cents } from '../sales/sales-money.js';

/**
 * Retenções na NFS-e (Spec Anexo IV D3 a D8, RN3 a RN8, RN10). Funções puras, fonte única: a prévia e o detalhe da venda chamam daqui.
 * Dinheiro sempre em centavos inteiros (bigint) e percentuais em décimos de milésimo; nunca ponto flutuante.
 */
export type WithholdingTax = { issRatePercent: string | null; inssRatePercent: string | null; issWithholdingSuggestion: boolean | null } | null | undefined;
export type SaleInssFields = {
  inssRatePercentOverride: string | null; inssMaterialsAmount: string; inssEquipmentAmount: string; inssHospitalCleaning: boolean; inssContractItemized: boolean;
};
export type NfseInssWithholding = {
  ratePercent: string; grossBase: string; materials: string; equipment: string; base: string; floorPercent: string; contractItemized: boolean; amount: string;
};
export type NfseWithholding = { issRatePercent: string | null; inss: NfseInssWithholding | null };
export type WithholdingEstimate = { inssAmount: string; issAmount: string; estimatedNet: string };
export type WithholdingCode = 'WITHHOLDING_MEI' | 'ISS_RATE_REQUIRED' | 'INSS_RETENTION_ANNEX_IV_ONLY' | 'INSS_RATE_ABOVE_LIMIT' | 'INSS_BASE_BELOW_MINIMUM' | 'INSS_AMOUNT_INVALID' | 'WITHHOLDING_CUSTOMER_REQUIRED';
export type WithholdingFinding = { code: WithholdingCode; target: 'service' | 'sale' | 'customer'; message: string };
export type WithholdingInput = {
  serviceName: string; simplesOption: string | null; simplesActivityCode: string | null; nationalTaxCode: string | null;
  grossAmount: string; discountAmount: string; tax: WithholdingTax; sale: SaleInssFields;
  customer: { kind: string | null; taxId: string | null; addressComplete: boolean };
};

/** Categoria da atividade do Simples para o Anexo IV sem construção civil (a única que tem retenção de INSS). */
export const ANNEX_IV_ACTIVITY = '14';
const SCALE = 10000n;
const ISS_MAX_E4 = 5n * SCALE; // LC 116, art. 8º-A
const INSS_MAX_E4 = 11n * SCALE; // IN RFB 2110, art. 110

/** '2.5000' vira 25000n (percentual × 10⁴). */
export const rateE4 = (value: string) => { const [int, frac = ''] = value.split('.'); return BigInt(int) * SCALE + BigInt(frac.padEnd(4, '0').slice(0, 4)); };
/** Centavos × percentual, arredondado para centavos com metade para cima (D5). */
export const percentOfCents = (baseCents: bigint, rate: string) => (baseCents * rateE4(rate) + 500000n) / 1000000n;
const twoDecimals = (e4: bigint) => `${e4 / SCALE}.${String((e4 % SCALE) / 100n).padStart(2, '0')}`;
/** O `pAliq` da DPS tem 2 casas: com mais casas significativas a alíquota não vai arredondada em silêncio (desvio 5 do Plan). */
const validIssRate = (rate: string | null) => { if (!rate) return false; const e4 = rateE4(rate); return e4 > 0n && e4 <= ISS_MAX_E4 && e4 % 100n === 0n; };

/** Piso da base do INSS: IN RFB 2110/2022, art. 117 (conferido na Task 5.1). O cTribNac 07.10 é limpeza e conservação. */
export function inssFloorPercent(nationalTaxCode: string | null, hospitalCleaning: boolean): bigint {
  if (nationalTaxCode?.startsWith('0710')) return hospitalCleaning ? 65n : 80n;
  return 50n;
}

/** O endereço completo que a DPS exige do tomador (logradouro, número, bairro, CEP e município). */
export const isCustomerAddressComplete = (customer: { street: string | null; number: string | null; district: string | null; postalCode: string | null; cityIbgeCode: string | null }) =>
  [customer.street, customer.number, customer.district, customer.postalCode, customer.cityIbgeCode].every(Boolean);

export function checkWithholding(input: WithholdingInput): { findings: WithholdingFinding[]; withholding: NfseWithholding | null; estimate: WithholdingEstimate | null } {
  const none = { withholding: null, estimate: null };
  const findings: WithholdingFinding[] = [];
  const add = (code: WithholdingCode, target: WithholdingFinding['target'], message: string) => findings.push({ code, target, message });
  const s = input.serviceName;
  const inssRate = input.sale.inssRatePercentOverride ?? input.tax?.inssRatePercent ?? null;
  const wantsInss = !!inssRate && rateE4(inssRate) > 0n;
  const wantsIss = !!input.tax?.issWithholdingSuggestion;
  if (!wantsInss && !wantsIss) return { findings, ...none };
  if (input.simplesOption === '2') {
    add('WITHHOLDING_MEI', 'service', `Notas de MEI não podem ter retenção de ISS nem de INSS. Revise o controle tributário de ${s}.`);
    return { findings, ...none };
  }
  const issRate = input.tax?.issRatePercent ?? null;
  if (wantsIss && !validIssRate(issRate)) add('ISS_RATE_REQUIRED', 'service', `Informe o ISS (%) no controle tributário de ${s}, entre 0,01% e 5,00%. Ele vai na nota como alíquota do ISS retido.`);
  const netCents = cents(input.grossAmount) - cents(input.discountAmount);
  let inss: NfseInssWithholding | null = null;
  if (wantsInss && input.simplesActivityCode !== ANNEX_IV_ACTIVITY) {
    add('INSS_RETENTION_ANNEX_IV_ONLY', 'service', `A retenção de INSS só se aplica a serviços do Anexo IV (categoria 14). Zere o INSS de ${s} no controle tributário ou na venda.`);
  } else if (wantsInss && rateE4(inssRate!) > INSS_MAX_E4) {
    // RN5a: revisão antiga do controle com mais de 11%. Os adicionais de aposentadoria especial não são atendidos; não calcula o INSS.
    add('INSS_RATE_ABOVE_LIMIT', 'service', `O INSS (%) de ${s} passa de 11%. A retenção de INSS na cessão de mão de obra é de 11%, e os adicionais de aposentadoria especial não são atendidos pelo GestãoNF. Ajuste o controle tributário ou o percentual na venda.`);
  } else if (wantsInss) {
    const materials = cents(input.sale.inssMaterialsAmount);
    const equipment = cents(input.sale.inssEquipmentAmount);
    const baseCents = netCents - materials - equipment;
    // Art. 116: com os valores discriminados no contrato não há piso; art. 117: sem discriminação e com dedução, vale o piso (RN6).
    const floorPct = input.sale.inssContractItemized || materials + equipment === 0n ? 0n : inssFloorPercent(input.nationalTaxCode, input.sale.inssHospitalCleaning);
    const value = baseCents > 0n ? percentOfCents(baseCents, inssRate!) : 0n;
    if (floorPct > 0n && baseCents * 100n < netCents * floorPct) {
      add('INSS_BASE_BELOW_MINIMUM', 'sale', `A base da retenção de INSS de ${s} ficou abaixo do mínimo de ${floorPct}% do valor do serviço, exigido pela Receita quando os valores de materiais e equipamentos não estão discriminados no contrato. Reduza esses valores ou marque que eles estão discriminados no contrato.`);
    } else if (value <= 0n || value >= cents(input.grossAmount)) {
      // E0699: vRetCP maior que zero e menor que o valor do serviço.
      add('INSS_AMOUNT_INVALID', 'sale', `A retenção de INSS de ${s} precisa ser maior que zero e menor que o valor do serviço. Revise o percentual e os descontos na venda.`);
    } else {
      inss = { ratePercent: inssRate!, grossBase: amount(netCents), materials: amount(materials), equipment: amount(equipment), base: amount(baseCents),
        floorPercent: String(floorPct), contractItemized: input.sale.inssContractItemized, amount: amount(value) };
    }
  }
  const c = input.customer;
  if (c.kind !== 'PJ' || !c.taxId || c.taxId.length !== 14 || !c.addressComplete)
    add('WITHHOLDING_CUSTOMER_REQUIRED', 'customer', `Para reter ISS ou INSS, o cliente precisa ser pessoa jurídica com CNPJ e endereço completo. Revise o cadastro do cliente ou o controle tributário de ${s}.`);
  if (findings.length) return { findings, ...none };
  const issCents = wantsIss ? percentOfCents(netCents, issRate!) : 0n;
  const inssCents = inss ? cents(inss.amount) : 0n;
  return {
    findings,
    withholding: { issRatePercent: wantsIss ? twoDecimals(rateE4(issRate!)) : null, inss },
    estimate: { inssAmount: amount(inssCents), issAmount: amount(issCents), estimatedNet: amount(netCents - inssCents - issCents) },
  };
}

export const brl = (value: string) => { const [int, dec] = value.split('.'); return `R$ ${int.replace(/\B(?=(\d{3})+(?!\d))/g, '.')},${dec}`; };
const brRate = (value: string) => { const [int, frac = ''] = value.split('.'); const f = frac.replace(/0+$/, ''); return f ? `${int},${f}` : int; };
/** Discriminação exigida para deduzir materiais e equipamentos (IN RFB 2110, art. 116), com o título do destaque do art. 121 (Spec D8, F5a). */
export const inssDescriptionLine = (i: NfseInssWithholding) =>
  `Retenção para a Previdência Social (${brRate(i.ratePercent)}%): ${brl(i.amount)}, sobre a base de ${brl(i.base)}. Valor do serviço: ${brl(i.grossBase)}. Materiais: ${brl(i.materials)}. Equipamentos: ${brl(i.equipment)}.`;
