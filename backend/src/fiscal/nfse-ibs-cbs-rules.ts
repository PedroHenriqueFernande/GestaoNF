import { cstOf, isAcceptedClassCode, isAcceptedOperationIndicator, isListedCombination, requiresCustomerAddress } from './ibs-cbs-tables.js';
import type { NfseIbsCbs } from './nfse.types.js';

/** Regras do IBS/CBS da prévia (Spec IBS/CBS 5 e 9). Funções puras: sem banco, sem relógio. */
export type IbsCbsFinding = { code: string; message: string; severity: 'ERROR' | 'WARNING' };
export const CUSTOMER_ADDRESS_REQUIRED_MESSAGE = 'Para esta nota, a SEFIN exige o endereço completo do cliente. Preencha logradouro, número, bairro, CEP e município no cadastro do cliente.';
const fix = 'Escolha outra opção na aba Fiscal do serviço e salve a venda novamente.';

/** RN10 (D12): categorias do Anexo IV bloqueadas em qualquer competência até a Spec dos Anexos IV/V. */
export const simplesAnnexFinding = (activity: string | null, service: string) =>
  activity === '13' || activity === '14' ? { code: 'SIMPLES_ANNEX_UNSUPPORTED', message: `${service} está na categoria do Anexo IV do Simples Nacional, que o GestãoNF ainda não atende.` } : null;

/** RN3: só ME/EPP; o GestãoNF atende só o IBS/CBS pelo DAS (D11). */
export function companyIbsCbsFinding(simplesOption: string | null, regime: string | null) {
  if (simplesOption !== '3' || regime === '1') return null;
  return regime
    ? { code: 'IBS_CBS_REGIME_UNSUPPORTED', message: 'O GestãoNF emite notas apenas para empresas que recolhem o IBS e a CBS pelo Simples Nacional (no DAS). Revise a apuração do IBS e da CBS em Cadastros › Empresa.' }
    : { code: 'IBS_CBS_REGIME_REQUIRED', message: 'Informe como a empresa apura o IBS e a CBS em Cadastros › Empresa. Notas com competência a partir de 01/01/2027 precisam dessa informação.' };
}

/** RN4 a RN8 e RN11 para um item com competência a partir de 2027. O grupo só sai sem erro destas regras. */
export function checkIbsCbsItem(item: { serviceName: string; nationalTaxCode: string | null; nbsCode: string | null; operationIndicatorCode: string | null; classCode: string | null }) {
  const findings: IbsCbsFinding[] = [];
  const { serviceName: s, operationIndicatorCode: op, classCode: cls } = item;
  if (!item.nbsCode) findings.push({ severity: 'ERROR', code: 'IBS_CBS_NBS_REQUIRED', message: `Informe o código NBS de ${s} na aba Fiscal do serviço. Ele é obrigatório nas notas com IBS/CBS.` });
  if (!op || !cls) {
    findings.push({ severity: 'ERROR', code: 'IBS_CBS_CLASSIFICATION_REQUIRED', message: `Informe o código indicador da operação e a classificação do IBS/CBS de ${s} na aba Fiscal do serviço.` });
    return { findings, requiresCustomerAddress: false, group: null as NfseIbsCbs | null };
  }
  const opOk = isAcceptedOperationIndicator(op);
  const clsOk = isAcceptedClassCode(cls);
  if (!opOk) findings.push({ severity: 'ERROR', code: 'OPERATION_INDICATOR_UNSUPPORTED', message: `O código indicador da operação ${op} de ${s} não é aceito nesta versão do GestãoNF. ${fix}` });
  if (!clsOk) findings.push({ severity: 'ERROR', code: 'IBS_CBS_CLASS_UNSUPPORTED', message: `A classificação do IBS/CBS ${cls} de ${s} não é aceita nesta versão do GestãoNF. ${fix}` });
  if (opOk && clsOk && item.nationalTaxCode && item.nbsCode && !isListedCombination(item.nationalTaxCode, item.nbsCode, op, cls)) {
    findings.push({ severity: 'WARNING', code: 'IBS_CBS_COMBINATION_UNLISTED', message: `A combinação do código indicador da operação com a classificação do IBS/CBS de ${s} não consta na tabela oficial de correlação. Confira com o seu contador antes de emitir.` });
  }
  const group: NfseIbsCbs | null = findings.some(f => f.severity === 'ERROR') ? null : { operationIndicatorCode: op, cst: cstOf(cls), classCode: cls };
  return { findings, requiresCustomerAddress: opOk && requiresCustomerAddress(op), group };
}
