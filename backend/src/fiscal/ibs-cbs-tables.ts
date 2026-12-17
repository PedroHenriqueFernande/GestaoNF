import { readFileSync } from 'node:fs';

/** Versão das tabelas oficiais (Anexos VII e VIII, cClassTrib). Nova versão = nova pasta + teste de carga (Spec R5). */
export const IBS_CBS_TABLES_VERSION = 'rtc-20261216';
type Incidence = 'PROVIDER_ESTABLISHMENT' | 'SERVICE_PLACE' | 'CUSTOMER_ADDRESS' | 'RECIPIENT_ADDRESS' | 'OTHER';
type OperationIndicator = { code: string; label: string; place: string; nfse: boolean; incidence: Incidence };
type ClassCode = { code: string; cst: string; label: string; nfse: boolean; requiresGroup: boolean | null; requiresRegular: boolean | null; allowsDeferral: boolean | null };
type Correlation = { item: string; nbs: string; simplesActivity: string | null; operationIndicator: string; classCode: string };
export type IbsCbsCombination = { operationIndicatorCode: string; operationIndicatorLabel: string; requiresCustomerAddress: boolean; classCode: string; cst: string; classLabel: string };

const load = <T>(file: string) => JSON.parse(readFileSync(new URL(`./contracts/${IBS_CBS_TABLES_VERSION}/${file}`, import.meta.url), 'utf8')) as T;
const indicators = new Map(load<OperationIndicator[]>('operation-indicators.json').map(o => [o.code, o]));
const classes = new Map(load<ClassCode[]>('class-codes.json').map(c => [c.code, c]));
const byPair = new Map<string, Correlation[]>();
for (const row of load<Correlation[]>('correlation.json')) {
  const key = `${row.item}|${row.nbs}`;
  byPair.set(key, [...(byPair.get(key) ?? []), row]);
}

const annexViiiNbs = new Set([...byPair.values()].flat().map(r => r.nbs));
/** NBS usados pelo Anexo VIII; complementa o Anexo B na validação de NBS (D20). */
export const isAnnexViiiNbsCode = (code: string) => annexViiiNbs.has(code);

/**
 * D7: tomador no Brasil, operação onerosa, prestação no município da empresa. Os demais cIndOp do Anexo VII ficam fora desta versão:
 * imóvel 02xxxx (E0932), exterior (100102, 100302), não onerosos (100201, 100401, 100601), bens (01xxxx, 100501, 100502),
 * evento (040101), transporte (06xxxx, 07xxxx), via (080101) e portuário (050201).
 */
export const ACCEPTED_OPERATION_INDICATORS: ReadonlySet<string> = new Set(['030101', '030102', '050101', '050102', '100101', '100301']);
/**
 * D8: Anexo VIII, válidos para NFS-e, CST 000 ou 200, exigem o grupo e não exigem tributação regular. Fora:
 * 010002, 011001, 011003, 011005 (CST 010 e 011, fora de 000/200); 400001 (sem tributação: E0859 proíbe cIndOp, mas o XSD 1.01 o exige);
 * 820001 a 820003, 820006 e 820007 (CST 820, documento específico).
 */
export const ACCEPTED_CLASS_CODES: ReadonlySet<string> = new Set(['000001', '200016', '200021', '200025', '200027', '200028', '200029', '200037', '200038', '200039',
  '200040', '200041', '200042', '200043', '200044', '200045', '200046', '200048', '200051', '200052']);

export const operationIndicatorOf = (code: string) => indicators.get(code);
export const classCodeOf = (code: string) => classes.get(code);
/** RN11: o CST é sempre derivado da classificação. */
export const cstOf = (classCode: string) => classCode.slice(0, 3);
export const taxItemOf = (nationalTaxCode: string) => `${nationalTaxCode.slice(0, 2)}.${nationalTaxCode.slice(2, 4)}`;
export const isAcceptedOperationIndicator = (code: string) => ACCEPTED_OPERATION_INDICATORS.has(code) && !!indicators.get(code)?.nfse;
export const isAcceptedClassCode = (code: string) => ACCEPTED_CLASS_CODES.has(code) && !!classes.get(code)?.nfse;
/** RN9: local de incidência no endereço do tomador (Anexo VII). */
export const requiresCustomerAddress = (code: string) => indicators.get(code)?.incidence === 'CUSTOMER_ADDRESS';

const rowsFor = (nationalTaxCode: string, nbsCode: string) => byPair.get(`${taxItemOf(nationalTaxCode)}|${nbsCode}`) ?? [];
export function combinationsFor(nationalTaxCode: string, nbsCode: string): IbsCbsCombination[] {
  const seen = new Set<string>();
  const result: IbsCbsCombination[] = [];
  for (const row of rowsFor(nationalTaxCode, nbsCode)) {
    const id = `${row.operationIndicator}|${row.classCode}`;
    if (seen.has(id) || !isAcceptedOperationIndicator(row.operationIndicator) || !isAcceptedClassCode(row.classCode)) continue;
    seen.add(id);
    result.push({ operationIndicatorCode: row.operationIndicator, operationIndicatorLabel: indicators.get(row.operationIndicator)!.label,
      requiresCustomerAddress: requiresCustomerAddress(row.operationIndicator), classCode: row.classCode, cst: cstOf(row.classCode), classLabel: classes.get(row.classCode)!.label });
  }
  return result.sort((a, b) => a.operationIndicatorCode.localeCompare(b.operationIndicatorCode) || a.classCode.localeCompare(b.classCode));
}
/** RN14: só a combinação aceita e única pode ser preenchida automaticamente. */
export function uniqueCombination(nationalTaxCode: string, nbsCode: string) {
  const list = combinationsFor(nationalTaxCode, nbsCode);
  return list.length === 1 ? list[0] : null;
}
/** RN8: o par consta da correlação do Anexo VIII (aceito ou não). */
export const isListedCombination = (nationalTaxCode: string, nbsCode: string, operationIndicatorCode: string, classCode: string) =>
  rowsFor(nationalTaxCode, nbsCode).some(r => r.operationIndicator === operationIndicatorCode && r.classCode === classCode);
/** Contrato de GET /fiscal/ibs-cbs/options (Spec §8.2). */
export function ibsCbsOptions(nationalTaxCode: string, nbsCode: string) {
  const combinations = combinationsFor(nationalTaxCode, nbsCode);
  return { tablesVersion: IBS_CBS_TABLES_VERSION, combinations, unique: combinations.length === 1 };
}
