import { WorkspaceAccessRevoked, usePermissions } from '../permissions/usePermissions';
import { useContext, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import type { KeyboardEvent as ReactKeyboardEvent, ReactNode } from 'react';
import { flushSync } from 'react-dom';
import { zodResolver } from '@hookform/resolvers/zod';
import { useQuery } from '@tanstack/react-query';
import { Save, X } from 'lucide-react';
import { Controller, useForm } from 'react-hook-form';
import { PERMISSION_DENIED_MESSAGE } from '@gestaonf/permissions';
import { api, ApiError, type Company, type Service, type ServiceInput } from '../../api/client';
import { CompanyFilter } from '../../components/CompanyFilter';
import { SERVICE_DESCRIPTION_MAX } from './service-limits';
import { ServiceIbsCbsFields } from './ServiceIbsCbsFields';
import { serviceSchema, type FieldName, type Values } from './service-form-schema';
import './services.css';

const TABS = [{ id: 'service', label: 'Serviço' }, { id: 'fiscal', label: 'Fiscal' }] as const;
type TabId = (typeof TABS)[number]['id'];
/** Campos na ordem em que aparecem na tela; o primeiro com erro recebe o foco. */
const FIELD_TAB: Record<FieldName, TabId> = {
  name: 'service', internalCode: 'service', suggestedUnitPrice: 'service', description: 'service',
  nationalTaxCode: 'fiscal', nbsCode: 'fiscal', municipalTaxCode: 'fiscal', simplesActivityCode: 'fiscal', operationIndicatorCode: 'fiscal', ibsCbsClassCode: 'fiscal',
};
const FIELD_ORDER = Object.keys(FIELD_TAB) as FieldName[];

function defaults(service?: Service): Values {
  return {
    name: service?.name ?? '',
    internalCode: service?.internalCode ?? '',
    description: service?.description ?? '',
    suggestedUnitPrice: service?.suggestedUnitPrice?.replace('.', ',') ?? '',
    nationalTaxCode: service?.nationalTaxCode ?? '',
    operationIndicatorCode: service?.operationIndicatorCode ?? '',
    ibsCbsClassCode: service?.ibsCbsClassCode ?? '',
    nbsCode: service?.nbsCode ?? '',
    simplesActivityCode: service?.simplesActivityCode ?? '',
    municipalTaxCode: '',
  };
}

/**
 * Código de tributação municipal (cTribMun) do serviço na cidade da empresa: a emissão só atende o município da
 * empresa, então a tela grava apenas esse. A cidade vem do CEP do cadastro da empresa.
 * `changed` evita gravar quando nada mudou; `code: null` remove o código salvo.
 */
export type ServiceMunicipalCode = { municipalityIbgeCode: string; code: string | null; changed: boolean };

/** O par do IBS/CBS só vai se o usuário mexeu nele: reenviar o par salvo sem mudança o transformaria em MANUAL (D3, D4). */
function payload(values: Values, touchedPair: boolean): ServiceInput {
  const nullable = (value: string) => value.trim() || null;
  return {
    name: values.name.trim(),
    internalCode: nullable(values.internalCode),
    description: nullable(values.description),
    suggestedUnitPrice: nullable(values.suggestedUnitPrice.replace(',', '.')),
    nationalTaxCode: nullable(values.nationalTaxCode),
    nbsCode: nullable(values.nbsCode),
    simplesActivityCode: values.simplesActivityCode || null,
    ...(touchedPair ? { operationIndicatorCode: values.operationIndicatorCode || null, ibsCbsClassCode: values.ibsCbsClassCode || null } : {}),
  };
}

function Field({ label, required, error, hint, children }: { label: string; required?: boolean; error?: string; hint?: string; children: ReactNode }) {
  return <label className="field"><span>{label}{required && <b> *</b>}</span>{children}{hint && <small className="field-hint">{hint}</small>}{error && <small className="field-error">{error}</small>}</label>;
}

export function ServiceForm({ companyId, service, companyChoice, canEditPrice, onClose, onSave, saving, saveError }: {
  companyId: string;
  service?: Service;
  companyChoice?: { companies: readonly Company[]; value: string; visible: boolean; onChange: (id: string) => void };
  /** Sem `services.edit_price`, o preço de um serviço existente fica somente leitura (D6). */
  canEditPrice: boolean;
  onClose: () => void;
  onSave: (input: ServiceInput, municipalCode: ServiceMunicipalCode | null, companyId?: string) => Promise<void>;
  saving: boolean;
  saveError: unknown;
}) {
  const priceLocked = !!service && !canEditPrice;
  const nameRef = useRef<HTMLInputElement | null>(null);
  const accessRevoked = useContext(WorkspaceAccessRevoked);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  // O foco no primeiro erro é nosso (focusFirstError): ele troca de aba antes de focar, o que o foco padrão do formulário não faz.
  const form = useForm<Values>({ resolver: zodResolver(serviceSchema), defaultValues: defaults(service), shouldFocusError: false });
  const [tab, setTab] = useState<TabId>('service');
  const tabRefs = useRef<Partial<Record<TabId, HTMLButtonElement | null>>>({});
  const baseId = useId();
  const tabId = (id: TabId) => `${baseId}-tab-${id}`;
  const panelId = (id: TabId) => `${baseId}-panel-${id}`;
  const access = usePermissions(companyId);
  const [companyError, setCompanyError] = useState('');
  const previousCompany = useRef(companyId);
  useEffect(() => {
    if (!service && previousCompany.current !== companyId) {
      form.setValue('municipalTaxCode', '', { shouldDirty: true });
      form.setValue('simplesActivityCode', '', { shouldDirty: true });
      form.clearErrors(['municipalTaxCode', 'simplesActivityCode']);
    }
    previousCompany.current = companyId;
  }, [companyId, service, form]);
  const validCompany = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(companyId) && access.can('services.access') && (!!service || access.can('services.create')) && (!companyChoice || companyChoice.companies.some(company => company.id === companyId));
  const descriptionLength = form.watch('description')?.length ?? 0;
  const showFatorRHint = form.watch('simplesActivityCode') === '09';
  const fatorRHintId = `${baseId}-fator-r`;
  const company = useQuery({ queryKey: ['company', companyId], queryFn: () => api.company(companyId), enabled: validCompany && !accessRevoked });
  const companyProfile = validCompany ? company.data : undefined;
  const cityIbgeCode = companyProfile?.cityIbgeCode ?? null;
  // MEI não usa a categoria do Simples: o campo some e o valor já salvo é preservado.
  const isMei = companyProfile?.simplesNationalOption === '2';
  const savedCodes = useQuery({ queryKey: ['municipal-tax-codes', companyId, service?.id], queryFn: () => api.municipalTaxCodes(companyId, service!.id), enabled: validCompany && !!service && !accessRevoked });
  const savedCode = savedCodes.data?.find((item) => item.municipalityIbgeCode === cityIbgeCode)?.municipalTaxCode ?? '';
  // Ao abrir um serviço, o campo recebe o código já salvo para a cidade da empresa (sem sobrescrever o que já foi digitado).
  useEffect(() => { if (savedCode && !form.getFieldState('municipalTaxCode').isDirty) form.setValue('municipalTaxCode', savedCode); }, [savedCode, form]);
  const { errors } = form.formState;
  // O usuário escolheu o par do IBS/CBS (só os selects ligam). Não usar `dirtyFields`: voltar ao valor salvo o deixaria limpo.
  const [pairChosen, setPairChosen] = useState(false);
  const fiscalHasErrors = FIELD_ORDER.some((name) => FIELD_TAB[name] === 'fiscal' && !!errors[name]);
  const classificationPending = !!service && !service.operationIndicatorCode;
  const saveFeedback = saveError instanceof ApiError
    ? `${saveError.message} Serviço não foi salvo.`
    : form.formState.isSubmitted && Object.keys(errors).length > 0
      ? 'Corrija os campos indicados. Serviço não foi salvo.'
      : null;

  useLayoutEffect(() => {
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const lockPageScroll = !nameRef.current?.closest('dialog:modal');
    const root = document.documentElement;
    const hasScrollbarSpace = lockPageScroll && window.innerWidth > root.clientWidth;
    const originalOverflow = document.body.style.overflow;
    const originalGutter = root.style.scrollbarGutter;
    if (hasScrollbarSpace) {
      if (getComputedStyle(root).scrollbarGutter === 'auto') root.style.scrollbarGutter = 'stable';
      root.classList.add('service-form-scroll-gutter');
    }
    if (lockPageScroll) {
      document.body.style.overflow = 'hidden';
    }
    nameRef.current?.focus({ preventScroll: true });
    const onKeyDown = (event: KeyboardEvent) => { if (event.key === 'Escape') closeRef.current(); };
    document.addEventListener('keydown', onKeyDown);
    return () => {
      if (lockPageScroll) {
        document.body.style.overflow = originalOverflow;
      }
      if (hasScrollbarSpace) {
        root.style.scrollbarGutter = originalGutter;
        root.classList.remove('service-form-scroll-gutter');
      }
      document.removeEventListener('keydown', onKeyDown);
      previous?.focus({ preventScroll: true });
    };
  }, []);

  /** Troca para a aba do primeiro campo com erro (na ordem da tela) e põe o foco nele. */
  function focusFirstError(names: readonly string[]) {
    const first = FIELD_ORDER.find((name) => names.includes(name));
    if (!first) return;
    if (FIELD_TAB[first] !== tab) flushSync(() => setTab(FIELD_TAB[first]));
    form.setFocus(first);
  }

  function onTabKeyDown(event: ReactKeyboardEvent<HTMLButtonElement>) {
    const index = TABS.findIndex((item) => item.id === tab);
    const next = { ArrowRight: (index + 1) % TABS.length, ArrowLeft: (index - 1 + TABS.length) % TABS.length, Home: 0, End: TABS.length - 1 }[event.key];
    if (next === undefined) return;
    event.preventDefault();
    setTab(TABS[next].id);
    tabRefs.current[TABS[next].id]?.focus();
  }

  async function submit(values: Values) {
    if (accessRevoked) return;
    const destination = companyId;
    if (!validCompany) { setCompanyError('Escolha uma empresa autorizada para o cadastro.'); return; }
    const code = values.municipalTaxCode || null;
    const municipalCode = cityIbgeCode && !isMei ? { municipalityIbgeCode: cityIbgeCode, code, changed: (code ?? '') !== savedCode } : null;
    try { await onSave(payload(values, pairChosen), municipalCode, destination); }
    catch (error) {
      if (error instanceof ApiError) {
        const failed: string[] = [];
        for (const issue of error.issues) {
          if (issue.path in values) { form.setError(issue.path as FieldName, { message: issue.message }); failed.push(issue.path); }
        }
        if (error.status === 409) { form.setError('internalCode', { message: error.message }); failed.push('internalCode'); }
        focusFirstError(failed);
      }
    }
  }

  return <div className="drawer-backdrop">
    <aside className="drawer service-drawer" role="dialog" aria-modal="true" aria-labelledby="service-form-title">
      <div className="drawer__header">
        <div><p className="eyebrow">CADASTRO DE SERVIÇOS</p><h2 id="service-form-title">{service ? 'Editar serviço' : 'Novo serviço'}</h2><p>Dados comerciais e classificação para NFS-e.</p></div>
        <button data-workspace-close type="button" className="icon-button" onClick={onClose} aria-label="Fechar formulário"><X size={20} /></button>
      </div>
      <form id="service-form" onSubmit={form.handleSubmit(submit, (invalid) => focusFirstError(Object.keys(invalid)))} noValidate>
        <div className="service-tabs" role="tablist" aria-label="Seções do serviço">
          {TABS.map((item) => <button key={item.id} type="button" role="tab" id={tabId(item.id)} aria-selected={tab === item.id} aria-controls={panelId(item.id)}
            tabIndex={tab === item.id ? 0 : -1} className={tab === item.id ? 'is-active' : ''} ref={(element) => { tabRefs.current[item.id] = element; }}
            onClick={() => setTab(item.id)} onKeyDown={onTabKeyDown}>
            {item.label}
            {item.id === 'fiscal' && fiscalHasErrors && <><i className="service-tabs__mark service-tabs__mark--error" aria-hidden="true" /><span className="sr-only">, contém erros</span></>}
            {item.id === 'fiscal' && !fiscalHasErrors && classificationPending && <><i className="service-tabs__mark" aria-hidden="true" /><span className="sr-only">, classificação do IBS/CBS pendente</span></>}
          </button>)}
        </div>
        <div className="drawer__body service-form__body">
          <div role="tabpanel" id={panelId('service')} aria-labelledby={tabId('service')} hidden={tab !== 'service'} className="service-form__panel">
            {companyChoice?.visible && <CompanyFilter className="field" mode="creation" label="Empresa" companies={companyChoice.companies} value={validCompany ? companyChoice.value : ''} disabled={saving || form.formState.isSubmitting} onChange={id => { setCompanyError(''); companyChoice.onChange(id); }} />}
            {!service && !!companyId && !validCompany && <p className="inline-error" role="alert">A empresa selecionada está indisponível para este cadastro. Selecione outro destino ou feche a operação. Os dados preenchidos foram preservados.</p>}
            {companyError && <small className="field-error" role="alert">{companyError}</small>}
            <div className="form-grid form-grid--two">
              <Field label="Nome do serviço" required error={errors.name?.message}><Controller name="name" control={form.control} render={({ field }) => <input {...field} ref={(element) => { field.ref(element); nameRef.current = element; }} placeholder="Ex.: Consultoria técnica" aria-invalid={!!errors.name} />} /></Field>
              <Field label="Código interno" error={errors.internalCode?.message}><input placeholder="Ex.: SERV-001" aria-invalid={!!errors.internalCode} {...form.register('internalCode')} /></Field>
            </div>
            <Field label="Valor do serviço" error={errors.suggestedUnitPrice?.message} hint={priceLocked ? PERMISSION_DENIED_MESSAGE : undefined}><input placeholder="0,00" inputMode="decimal" readOnly={priceLocked} aria-invalid={!!errors.suggestedUnitPrice} {...form.register('suggestedUnitPrice')} /></Field>
            <Field label="Descrição" error={errors.description?.message} hint={`${descriptionLength}/${SERVICE_DESCRIPTION_MAX} caracteres`}><textarea className="service-form__description" rows={3} maxLength={SERVICE_DESCRIPTION_MAX} placeholder="Descreva o serviço..." aria-invalid={!!errors.description} {...form.register('description')} /></Field>
          </div>
          <div role="tabpanel" id={panelId('fiscal')} aria-labelledby={tabId('fiscal')} hidden={tab !== 'fiscal'} className="service-form__panel">
            {classificationPending && <p className="service-form__notice" role="status">Classificação do IBS/CBS pendente. Ela é necessária para notas com competência a partir de 01/01/2027.</p>}
            <div className="form-grid form-grid--two">
              <Field label="Código de tributação nacional" error={errors.nationalTaxCode?.message} hint="6 dígitos, sem pontuação."><input placeholder="000000" inputMode="numeric" maxLength={6} aria-invalid={!!errors.nationalTaxCode} {...form.register('nationalTaxCode', { onChange: (event) => { event.target.value = event.target.value.replace(/\D/g, '').slice(0, 6); } })} /></Field>
              <Field label="Código NBS" error={errors.nbsCode?.message} hint="9 dígitos, quando aplicável."><input placeholder="000000000" inputMode="numeric" maxLength={9} aria-invalid={!!errors.nbsCode} {...form.register('nbsCode', { onChange: (event) => { event.target.value = event.target.value.replace(/\D/g, '').slice(0, 9); } })} /></Field>
            </div>
            {!isMei && <Field label="Código municipal" error={errors.municipalTaxCode?.message} hint={company.isSuccess && !cityIbgeCode ? 'Informe o CEP da empresa para usar.' : undefined}>
              <input placeholder="000" inputMode="numeric" maxLength={3} disabled={!cityIbgeCode} title={companyProfile?.cityName ? `Código de tributação do serviço em ${companyProfile.cityName}` : undefined} aria-invalid={!!errors.municipalTaxCode} {...form.register('municipalTaxCode', { onChange: (event) => { event.target.value = event.target.value.replace(/\D/g, '').slice(0, 3); } })} />
            </Field>}
            {!isMei && <Field label="Categoria da atividade no Simples Nacional" error={errors.simplesActivityCode?.message} hint="Opcional. Indica como este serviço se enquadra no Simples. Confirme a categoria com seu contador.">
              <select aria-describedby={showFatorRHint ? fatorRHintId : undefined} {...form.register('simplesActivityCode')}><option value="">Não informado</option>
                <option value="07">Serviços tributados exclusivamente pelo Anexo III</option>
                <option value="08">Contabilidade com ISS fixo no município - Anexo III</option>
                <option value="09">Serviços sujeitos ao Fator R - Anexo III ou V</option>
                <option value="10">Transporte municipal de passageiros - Anexo III</option>
                <option value="11">Locação e operações sem incidência de ISS - Anexo III</option>
                <option value="12">Construção civil - Anexo III</option>
                {/* A 13 não é atendida: só continua selecionável num serviço que já a tem gravada (Spec Anexo IV D1). */}
                <option value="13" disabled={service?.simplesActivityCode !== '13'}>Construção civil - Anexo IV (não atendido)</option>
                <option value="14">Serviços tributados pelo Anexo IV (sem construção civil)</option>
                <option value="90">Operações não tributadas</option>
              </select>
              {showFatorRHint && <small id={fatorRHintId} className="field-hint">Anexo atual do Fator R da empresa: {companyProfile?.fatorRAnnex ? `Anexo ${companyProfile.fatorRAnnex}` : 'não informado'}</small>}
            </Field>}
            <ServiceIbsCbsFields companyId={companyId} enabled={validCompany && !accessRevoked} form={form} service={service} chosen={pairChosen} onChoose={() => setPairChosen(true)} />
          </div>
        </div>
        {saveFeedback && <div className="drawer__save-feedback" role="alert">{saveFeedback}</div>}
        {accessRevoked && <p className="inline-error" role="alert">O acesso a esta empresa foi alterado. Os dados preenchidos foram preservados. Feche esta operação para continuar.</p>}
        <div className="drawer__footer"><button type="button" className="button button--secondary" data-workspace-close onClick={onClose}>Cancelar</button><button type="submit" className="button button--primary" disabled={saving || accessRevoked || !validCompany}><Save size={17} />{saving ? 'Salvando...' : service ? 'Salvar alterações' : 'Cadastrar serviço'}</button></div>
      </form>
    </aside>
  </div>;
}
