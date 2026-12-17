import { uniqueCombination } from '../fiscal/ibs-cbs-tables.js';

export type IbsCbsSource = 'AUTO' | 'MANUAL';
export type ServiceIbsCbs = { operationIndicatorCode: string | null; ibsCbsClassCode: string | null; ibsCbsSource: IbsCbsSource | null };
type Codes = { nationalTaxCode?: string | null; nbsCode?: string | null; operationIndicatorCode?: string | null; ibsCbsClassCode?: string | null };
type Existing = { nationalTaxCode: string | null; nbsCode: string | null } & ServiceIbsCbs;

/**
 * D4/RN14: único ponto que decide a classificação gravada no serviço. Devolve só as colunas que mudam.
 * Par informado = MANUAL. Recalcula (única preenche AUTO, senão limpa) quando o par vem nulo, quando o serviço ainda não tem par
 * ou quando é AUTO e o cTribNac/NBS mudou. MANUAL só muda por pedido explícito.
 */
export function resolveServiceIbsCbs(existing: Existing | null, input: Codes): Partial<ServiceIbsCbs> {
  if (input.operationIndicatorCode && input.ibsCbsClassCode) return { operationIndicatorCode: input.operationIndicatorCode, ibsCbsClassCode: input.ibsCbsClassCode, ibsCbsSource: 'MANUAL' };
  const nationalTaxCode = input.nationalTaxCode !== undefined ? input.nationalTaxCode : existing?.nationalTaxCode ?? null;
  const nbsCode = input.nbsCode !== undefined ? input.nbsCode : existing?.nbsCode ?? null;
  const cleared = input.operationIndicatorCode === null; // o schema garante que o par vem junto
  const codesChanged = !existing || nationalTaxCode !== existing.nationalTaxCode || nbsCode !== existing.nbsCode;
  const recompute = cleared || !existing?.operationIndicatorCode || (existing.ibsCbsSource === 'AUTO' && codesChanged);
  if (!recompute) return {};
  const unique = nationalTaxCode && nbsCode ? uniqueCombination(nationalTaxCode, nbsCode) : null;
  return unique ? { operationIndicatorCode: unique.operationIndicatorCode, ibsCbsClassCode: unique.classCode, ibsCbsSource: 'AUTO' }
    : { operationIndicatorCode: null, ibsCbsClassCode: null, ibsCbsSource: null };
}
