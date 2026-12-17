import { useId } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Controller, useFormState, useWatch, type UseFormReturn } from 'react-hook-form';
import { api, type IbsCbsCombination, type IbsCbsOptions, type Service } from '../../api/client';
import type { Values } from './service-form-schema';

const NATIONAL_TAX_CODE = /^\d{6}$/;
const NBS_CODE = /^\d{9}$/;
const OUTSIDE_TABLE = '(fora da tabela oficial)';

type Pair = { operationIndicatorCode: string; ibsCbsClassCode: string };
const EMPTY: Pair = { operationIndicatorCode: '', ibsCbsClassCode: '' };

/**
 * Par exibido, derivado no render (Spec IBS/CBS 11.1), na mesma regra que o servidor aplica ao salvar (D4):
 * o que o usuário mexeu vale; senão o par salvo (sempre se for MANUAL; se AUTO, enquanto cTribNac e NBS não mudarem);
 * senão a combinação única da tabela oficial.
 */
export function displayedPair(input: { touched: boolean; form: Pair; saved?: Service; codesChanged: boolean; options?: IbsCbsOptions }): Pair {
  if (input.touched) return input.form;
  const { saved } = input;
  if (saved?.operationIndicatorCode && saved.ibsCbsClassCode && (saved.ibsCbsSource === 'MANUAL' || !input.codesChanged)) {
    return { operationIndicatorCode: saved.operationIndicatorCode, ibsCbsClassCode: saved.ibsCbsClassCode };
  }
  const only = input.options?.unique ? input.options.combinations[0] : undefined;
  return only ? { operationIndicatorCode: only.operationIndicatorCode, ibsCbsClassCode: only.classCode } : EMPTY;
}

function distinctOperations(combinations: readonly IbsCbsCombination[]) {
  return [...new Map(combinations.map((item) => [item.operationIndicatorCode, item.operationIndicatorLabel])).entries()]
    .map(([code, label]) => ({ code, label }));
}

export function ServiceIbsCbsFields({ companyId, enabled, form, service, chosen, onChoose }: {
  companyId: string;
  /** Falso quando a empresa de destino não é válida: não consulta as opções. */
  enabled: boolean;
  form: UseFormReturn<Values>;
  service?: Service;
  /** Verdadeiro depois que o usuário escolheu o par neste formulário. Não vem do `dirtyFields`: escolher de novo o par salvo o deixaria "limpo" e a escolha se perderia. */
  chosen: boolean;
  onChoose: () => void;
}) {
  const ids = { operation: useId(), operationError: useId(), classCode: useId(), classError: useId(), status: useId() };
  const { control, setValue } = form;
  const [nationalTaxCode, nbsCode, operationValue, classValue] = useWatch({ control, name: ['nationalTaxCode', 'nbsCode', 'operationIndicatorCode', 'ibsCbsClassCode'] });
  const { errors, isSubmitted } = useFormState({ control, name: ['operationIndicatorCode', 'ibsCbsClassCode'] });
  const ready = enabled && NATIONAL_TAX_CODE.test(nationalTaxCode) && NBS_CODE.test(nbsCode);
  // A tabela é fixa por versão: sem refetch. A biblioteca descarta respostas de chaves antigas ao digitar.
  const query = useQuery({
    queryKey: ['ibs-cbs-options', companyId, nationalTaxCode, nbsCode],
    queryFn: () => api.ibsCbsOptions(companyId, nationalTaxCode, nbsCode),
    enabled: ready, staleTime: Infinity,
  });
  const options = ready ? query.data : undefined;
  const loading = ready && query.isPending;
  const failed = ready && query.isError;
  const noOptions = !!options && options.combinations.length === 0;

  const codesChanged = !!service && ((service.nationalTaxCode ?? '') !== nationalTaxCode || (service.nbsCode ?? '') !== nbsCode);
  const touched = chosen;
  const shown = displayedPair({ touched, form: { operationIndicatorCode: operationValue, ibsCbsClassCode: classValue }, saved: service, codesChanged, options });
  const autoSaved = !touched && service?.ibsCbsSource === 'AUTO' && !codesChanged && shown.operationIndicatorCode === service.operationIndicatorCode && shown.ibsCbsClassCode === service.ibsCbsClassCode;

  const combinations = options?.combinations ?? [];
  const classesOf = (operation: string) => combinations.filter((item) => item.operationIndicatorCode === operation);
  const operations = distinctOperations(combinations);
  const classes = classesOf(shown.operationIndicatorCode);
  const operationListed = operations.some((item) => item.code === shown.operationIndicatorCode);
  const classListed = classes.some((item) => item.classCode === shown.ibsCbsClassCode);
  // Valor exibido fora das opções entra marcado, para o usuário enxergar e trocar; sem tabela carregada, só o código.
  const outsideSuffix = options ? ` ${OUTSIDE_TABLE}` : '';

  const validate = { shouldDirty: true, shouldValidate: isSubmitted } as const;
  function chooseOperation(next: string) {
    onChoose();
    setValue('operationIndicatorCode', next, validate);
    const list = classesOf(next);
    const keep = list.some((item) => item.classCode === shown.ibsCbsClassCode) ? shown.ibsCbsClassCode : list.length === 1 ? list[0].classCode : '';
    setValue('ibsCbsClassCode', keep, validate);
  }
  function chooseClass(next: string) {
    onChoose();
    // Garante o cIndOp exibido no formulário: se ele vinha da combinação única, só o formulário passa a guardá-lo.
    if (!touched) setValue('operationIndicatorCode', shown.operationIndicatorCode, { shouldDirty: true });
    setValue('ibsCbsClassCode', next, validate);
  }

  const message = !ready ? 'Informe o código de tributação nacional e o código NBS para ver as opções de IBS/CBS.'
    : noOptions ? 'Não há opção de IBS/CBS atendida pelo GestãoNF para este código e esta NBS. Revise os códigos ou fale com o suporte.'
    : null;
  const operationError = errors.operationIndicatorCode?.message;
  const classError = errors.ibsCbsClassCode?.message;
  const usable = !!options && !noOptions;

  return <fieldset className="service-ibs" aria-busy={loading || undefined}>
    <legend>IBS/CBS</legend>
    {message && <p id={ids.status} className="service-ibs__status" role="status">{message}</p>}
    {failed && <div id={ids.status} className="service-ibs__status service-ibs__status--error" role="alert">
      <span>Não foi possível carregar as opções oficiais. Tente novamente.</span>
      <button type="button" className="button button--secondary" onClick={() => { void query.refetch(); }}>Tentar de novo</button>
    </div>}
    <div className="form-grid form-grid--two">
      <div className="field">
        <label htmlFor={ids.operation}>Código indicador da operação</label>
        <Controller name="operationIndicatorCode" control={control} render={({ field }) =>
          <select id={ids.operation} ref={field.ref} name={field.name} onBlur={field.onBlur} value={shown.operationIndicatorCode} disabled={!usable}
            onChange={(event) => chooseOperation(event.target.value)} aria-invalid={!!operationError} aria-describedby={operationError ? ids.operationError : undefined}>
            <option value="">Selecione</option>
            {shown.operationIndicatorCode && !operationListed && <option value={shown.operationIndicatorCode}>{`${shown.operationIndicatorCode}${outsideSuffix}`}</option>}
            {operations.map((item) => <option key={item.code} value={item.code}>{`${item.code} - ${item.label}`}</option>)}
          </select>} />
        {operationError && <small id={ids.operationError} className="field-error">{operationError}</small>}
      </div>
      <div className="field">
        <label htmlFor={ids.classCode}>Classificação do IBS/CBS</label>
        <Controller name="ibsCbsClassCode" control={control} render={({ field }) =>
          <select id={ids.classCode} ref={field.ref} name={field.name} onBlur={field.onBlur} value={shown.ibsCbsClassCode} disabled={!usable || !shown.operationIndicatorCode}
            onChange={(event) => chooseClass(event.target.value)} aria-invalid={!!classError} aria-describedby={classError ? ids.classError : undefined}>
            <option value="">Selecione</option>
            {shown.ibsCbsClassCode && !classListed && <option value={shown.ibsCbsClassCode}>{`${shown.ibsCbsClassCode}${outsideSuffix}`}</option>}
            {classes.map((item) => <option key={item.classCode} value={item.classCode}>{`${item.classCode} - ${item.classLabel}`}</option>)}
          </select>} />
        {classError && <small id={ids.classError} className="field-error">{classError}</small>}
      </div>
    </div>
    {shown.ibsCbsClassCode && <p className="service-ibs__cst">CST {shown.ibsCbsClassCode.slice(0, 3)}</p>}
    {autoSaved && <small className="field-hint">Preenchido automaticamente pela tabela oficial.</small>}
  </fieldset>;
}
