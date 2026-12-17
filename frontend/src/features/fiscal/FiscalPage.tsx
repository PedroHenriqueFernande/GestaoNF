import { useEffect, useId, useState, type FormEvent } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from 'react-router';
import { AlertCircle, Plus, RefreshCw, ShieldCheck } from 'lucide-react';
import { canOpenScreen, PERMISSION_DENIED_MESSAGE } from '@gestaonf/permissions';
import { api, ApiError, type ApiIssue, type FiscalSeries, type TaxProfile, type TaxRevisionInput, type User } from '../../api/client';
import { CompanyFilter } from '../../components/CompanyFilter';
import { useCompanyFilter, type CompanySelection } from '../../components/company-filter';
import { WorkspaceLayout } from '../../components/WorkspaceLayout';
import { openListItem } from '../../utils/open-list-item';
import { anyCompanyCanOpen, permissionView, usePermissions } from '../permissions/usePermissions';
import { FatorRCalculator } from './FatorRCalculator';
import { SeriesEditDialog } from './SeriesEditDialog';
import './fiscal.css';

const today = () => new Intl.DateTimeFormat('sv-SE', { year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
const blankRevision = (): TaxRevisionInput => ({ effectiveFrom: today(), issRatePercent: null, inssRatePercent: null,
  issWithholdingSuggestion: null, simplesTotalTaxPercent: null, notes: null });
// PIS, COFINS, CSLL e IR não existem no GestãoNF (Spec Alíquota D10).
const rateFields: Array<[keyof TaxRevisionInput, string]> = [['issRatePercent', 'ISS (%)'], ['inssRatePercent', 'INSS (%)']];
/** Retenção de INSS na venda só existe para serviços do Anexo IV (categoria 14; Spec Anexo IV D2). */
const INSS_ACTIVITY_CODE = '14';
/** Campos da revisão cujo erro do servidor aparece junto ao campo (a validação é do servidor; a tela só mostra a mensagem). */
const FIELD_ISSUE_KEYS = ['issRatePercent', 'inssRatePercent', 'simplesTotalTaxPercent'] as const;
type FieldIssueKey = (typeof FIELD_ISSUE_KEYS)[number];
const ISS_WITHHOLDING_HINT = 'O ISS (%) deste controle vai na nota como alíquota do ISS retido.';
const SIMPLES_TAX_HINT = 'Obrigatória para ME/EPP. Vai na nota como tributos aproximados e é diferente da alíquota do ISS. Confirme o percentual com seu contador.';
/** Vírgula ou ponto: o servidor recebe sempre o ponto e valida faixa e casas decimais (a tela só mostra a mensagem dele). */
const decimalFromInput = (text: string) => text.trim().replace(',', '.') || null;
const decimalToInput = (value: string | null) => value?.replace('.', ',') ?? '';
const INSS_HINT = 'Retenção de 11% só para serviços do Anexo IV (categoria 14).';
const INSS_BLOCKED_NOTE = 'A retenção de INSS só se aplica a serviços do Anexo IV.';

export function FiscalPage({ user, mode }: { user: User; mode: 'series' | 'tax' | 'fator-r' }) {
  const queryClient = useQueryClient();
  const formId = useId();
  // A calculadora do Fator R abre pela mesma permissão do controle de tributação (Spec Anexo IV §11).
  const screen = mode === 'series' ? 'fiscal-series' : 'fiscal-tax';
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  /** Erros de campo devolvidos pelo servidor (a validação do INSS é dele; a tela só mostra a mensagem no campo). */
  const [issues, setIssues] = useState<ApiIssue[]>([]);
  /** O erro geral veio só de campos: as mensagens ficam junto deles e o alerta geral não volta ao corrigi-los. */
  const [fieldOnly, setFieldOnly] = useState(false);
  const [busy, setBusy] = useState(false);
  const [seriesForm, setSeriesForm] = useState({ environment: 'HOMOLOGATION' as FiscalSeries['environment'], seriesNumber: '1', nextNumber: '1', isDefault: true });
  const [editingSeries, setEditingSeries] = useState<FiscalSeries | null>(null);
  const [name, setName] = useState('');
  const [scope, setScope] = useState<TaxProfile['scope']>('COMPANY');
  const [serviceId, setServiceId] = useState('');
  const [serviceSearch, setServiceSearch] = useState('');
  const [municipality, setMunicipality] = useState('');
  const [isDefault, setIsDefault] = useState(true);
  const [revision, setRevision] = useState<TaxRevisionInput>(blankRevision);
  const [editingProfile, setEditingProfile] = useState<TaxProfile | null>(null);

  const [touched, setTouched] = useState(false);
  const companies = useQuery({ queryKey: ['companies'], queryFn: api.companies });
  // Fiscal sempre opera sobre uma empresa: só as que abrem esta tela, sem a opção Todas.
  const eligible = companies.data?.filter(item => canOpenScreen(permissionView(companies.data, item.id).viewer, screen));
  const companyFilter = useCompanyFilter(user.id, screen, eligible, 'single');
  const filterScope = companyFilter.scope;
  const companyId = filterScope.kind === 'single' ? filterScope.companyId : '';
  /** Troca de empresa (ou perda de acesso) descarta rascunhos e modais da empresa anterior: nada segue para outro destino. */
  useEffect(() => {
    setError(''); setMessage(''); setIssues([]); setFieldOnly(false); setEditingProfile(null); setTouched(false);
    setSeriesForm({ environment: 'HOMOLOGATION', seriesNumber: '1', nextNumber: '1', isDefault: true });
    setName(''); setScope('COMPANY'); setServiceId(''); setServiceSearch(''); setMunicipality(''); setIsDefault(true); setRevision(blankRevision());
  }, [companyId, mode]);
  const access = usePermissions(companyId);
  /** A tela inteira já exige a chave do modo (Etapa 10); aqui ela libera as ações. */
  const canManage = access.can(mode === 'series' ? 'fiscal.series' : 'fiscal.tax');
  /** `fiscal.tax` não depende de `services.access`: sem ela, a lista de serviços não é pedida. */
  const canListServices = access.can('services.access');
  const profile = useQuery({ queryKey: ['company', companyId], queryFn: () => api.company(companyId), enabled: !!companyId });
  const series = useQuery({ queryKey: ['fiscal-series', companyId], queryFn: () => api.fiscalSeries(companyId), enabled: !!companyId && mode === 'series' });
  const isAvailableSeries = (row: FiscalSeries) => row.status === 'ACTIVE'
    && row.issuerTaxIdSnapshot === profile.data?.taxId && row.municipalityIbgeCode === profile.data.cityIbgeCode;
  const availableSeries = series.data?.filter(isAvailableSeries) ?? [];
  const canChooseSeries = availableSeries.length > 1;
  const defaults = availableSeries.filter(row => row.isDefault);
  const selectedSeriesId = availableSeries.length === 1 ? availableSeries[0].id : defaults.length === 1 ? defaults[0].id : null;
  const rules = useQuery({ queryKey: ['fiscal-tax', companyId], queryFn: () => api.taxProfiles(companyId), enabled: !!companyId && mode === 'tax' });
  const services = useQuery({ queryKey: ['fiscal-services', companyId, serviceSearch], queryFn: () => api.services(companyId, { status: 'ACTIVE', search: serviceSearch, page: 0, limit: 100 }), enabled: !!companyId && mode === 'tax' && canListServices });
  /** Derivado do escopo e do serviço escolhido: sem estado novo. Serviço ainda não carregado ou não escolhido não bloqueia; o servidor confere. */
  const chosenService = scope === 'COMPANY' ? undefined : services.data?.items.find(item => item.id === serviceId);
  const issueField = (issue: ApiIssue) => issue.path.split('.').pop() ?? '';
  const fieldIssue = (key: FieldIssueKey) => issues.find(issue => issueField(issue) === key)?.message;
  const clearIssue = (key: FieldIssueKey) => setIssues(previous => previous.filter(issue => issueField(issue) !== key));
  const inssError = fieldIssue('inssRatePercent');
  const simplesError = fieldIssue('simplesTotalTaxPercent');
  const issError = fieldIssue('issRatePercent');
  /** Só a ME/EPP informa a Alíquota do Simples, e só no controle tributário (Spec Anexo IV D9). */
  const meEpp = profile.data?.simplesNationalOption === '3';
  /** Só conta como erro de campo o que tem campo na tela: a alíquota do Simples só existe para ME/EPP. Sem o campo, o alerta geral mostra a mensagem. */
  const fieldVisible = (key: FieldIssueKey) => key !== 'simplesTotalTaxPercent' || meEpp;
  const onlyFieldIssues = (list: ApiIssue[]) => list.length > 0 && list.every(issue => { const key = issueField(issue) as FieldIssueKey; return FIELD_ISSUE_KEYS.includes(key) && fieldVisible(key); });
  const inssBlocked = !!chosenService && chosenService.simplesActivityCode !== INSS_ACTIVITY_CODE;
  const logout = useMutation({ mutationFn: api.logout, onSuccess: () => { queryClient.clear(); window.location.assign('/Clientes'); } });
  const accessError = [profile.error, series.error, rules.error].find(cause => cause instanceof ApiError && cause.status === 403);
  useEffect(() => { if (accessError) companyFilter.revokeSelection(accessError); }, [accessError, companyFilter.revokeSelection]);
  function changeCompany(next: CompanySelection) {
    if (busy || (next !== 'ALL' && next.companyId === companyId)) return;
    if (touched && !window.confirm('Há dados preenchidos que ainda não foram salvos. Trocar de empresa descarta esse rascunho. Continuar?')) return;
    companyFilter.setSelection(next);
  }

  async function run(action: () => Promise<unknown>, success: string) {
    setBusy(true); setError(''); setMessage(''); setIssues([]); setFieldOnly(false);
    try {
      await action();
      setTouched(false);
      await Promise.all([queryClient.invalidateQueries({ queryKey: ['fiscal-series', companyId] }),
        queryClient.invalidateQueries({ queryKey: ['fiscal-tax', companyId] })]);
      setMessage(success);
    } catch (cause) {
      const causeIssues = cause instanceof ApiError ? cause.issues : [];
      setIssues(causeIssues);
      setFieldOnly(onlyFieldIssues(causeIssues));
      // A empresa pode ter mudado de enquadramento em outra aba: o servidor exigiu a alíquota que a tela não mostrava. Recarrega a empresa.
      if (!meEpp && causeIssues.some(issue => issueField(issue) === 'simplesTotalTaxPercent')) void queryClient.invalidateQueries({ queryKey: ['company', companyId] });
      setError(cause instanceof Error ? cause.message : 'Não foi possível salvar. Tente novamente.');
    }
    finally { setBusy(false); }
  }

  function createSeries(event: FormEvent) {
    event.preventDefault();
    void run(async () => {
      await api.createFiscalSeries(companyId, {
        ...seriesForm,
        seriesNumber: Number(seriesForm.seriesNumber),
        isDefault: availableSeries.length === 0 || (canChooseSeries && seriesForm.isDefault),
      });
      setSeriesForm(previous => ({ ...previous, seriesNumber: String(Number(previous.seriesNumber) + 1) }));
    }, 'Série cadastrada. A numeração será consumida somente ao confirmar a emissão.');
  }

  function deleteSeries(row: FiscalSeries) {
    const number = String(row.seriesNumber).padStart(5, '0');
    const environment = row.environment === 'PRODUCTION' ? 'Produção' : 'Homologação';
    if (!window.confirm(`Excluir definitivamente a série ${number} de ${environment}?`)) return;

    void run(() => api.deleteFiscalSeries(companyId, row.id), 'Série excluída.');
  }

  function saveRule(event: FormEvent) {
    event.preventDefault();
    // O INSS bloqueado vai como null mesmo que o campo já tenha sido digitado antes de trocar o serviço; a alíquota do Simples só vai para ME/EPP.
    const revisionToSend: TaxRevisionInput = { ...revision, inssRatePercent: inssBlocked ? null : revision.inssRatePercent,
      simplesTotalTaxPercent: meEpp ? revision.simplesTotalTaxPercent : null };
    void run(async () => {
      if (editingProfile) {
        await api.addTaxRevision(companyId, editingProfile.id, { ...revisionToSend, expectedVersion: editingProfile.version });
      } else {
        await api.createTaxProfile(companyId, { name: name.trim(), scope, serviceId: scope === 'COMPANY' ? null : serviceId,
          municipalityIbgeCode: scope === 'SERVICE_MUNICIPALITY' ? municipality : null, isDefault, revision: revisionToSend });
      }
      setEditingProfile(null); setName(''); setRevision(blankRevision()); setScope('COMPANY'); setServiceId(''); setMunicipality('');
    }, editingProfile ? 'Nova revisão tributária registrada.' : 'Regra tributária cadastrada.');
  }

  /** Cancelar devolve o formulário ao estado de nova regra: sem nome, escopo ou valores herdados e sem rascunho a proteger. */
  function cancelRevision() {
    setEditingProfile(null); setName(''); setScope('COMPANY'); setServiceId(''); setServiceSearch(''); setMunicipality(''); setIsDefault(true); setRevision(blankRevision()); setTouched(false); setIssues([]); setFieldOnly(false);
  }

  function editRule(rule: TaxProfile) {
    const current = rule.revisions[0];
    const dayAfterCurrent = new Date(`${current.effectiveFrom}T00:00:00Z`);
    dayAfterCurrent.setUTCDate(dayAfterCurrent.getUTCDate() + 1);
    setEditingProfile(rule);
    setName(rule.name);
    setScope(rule.scope);
    setServiceId(rule.serviceId ?? '');
    setMunicipality(rule.municipalityIbgeCode ?? '');
    setRevision({ effectiveFrom: dayAfterCurrent.toISOString().slice(0, 10) > today() ? dayAfterCurrent.toISOString().slice(0, 10) : today(), issRatePercent: current.issRatePercent,
      inssRatePercent: current.inssRatePercent, issWithholdingSuggestion: current.issWithholdingSuggestion,
      simplesTotalTaxPercent: current.simplesTotalTaxPercent ?? null, notes: current.notes });
    document.getElementById('fiscal-rule-form')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  return <WorkspaceLayout user={user} companies={companies.data} operationCompanyId={companyId}
    supportCompanyId={companyId || undefined} onLogout={() => logout.mutate()} loggingOut={logout.isPending} className="fiscal-workspace">
    <main id="workspace-main" className="fiscal-page" tabIndex={-1}>
      <h1 className="sr-only">{mode === 'series' ? 'Séries e numeração' : mode === 'tax' ? 'Controle de tributação' : 'Fator R'}</h1>
      <nav className="fiscal-tabs" aria-label="Seções fiscais">{anyCompanyCanOpen(companies.data ?? [], 'fiscal-series') && <Link to="/fiscal/series" aria-current={mode === 'series' ? 'page' : undefined}>Séries e numeração</Link>}{anyCompanyCanOpen(companies.data ?? [], 'fiscal-tax') && <Link to="/fiscal/tributacao" aria-current={mode === 'tax' ? 'page' : undefined}>Controle de tributação</Link>}{anyCompanyCanOpen(companies.data ?? [], 'fiscal-tax') && <Link to="/fiscal/fator-r" aria-current={mode === 'fator-r' ? 'page' : undefined}>Fator R</Link>}</nav>
      {companyFilter.announcement && <p role="status">{companyFilter.announcement}</p>}
      {companies.isError && <p className="fiscal-alert fiscal-alert--error" role="alert"><AlertCircle size={17} />Não foi possível carregar as empresas. <button type="button" onClick={() => companies.refetch()}>Tentar novamente</button></p>}
      <div className="fiscal-company"><CompanyFilter mode="single" companies={eligible ?? []} value={companyFilter.filterSelection} onChange={changeCompany} disabled={busy || !eligible?.length} /></div>
      {companyFilter.revalidationBlocked && <p className="fiscal-alert fiscal-alert--error" role="alert"><AlertCircle size={17} />Não foi possível validar o acesso das empresas. <button type="button" onClick={companyFilter.retryScope}>Tentar novamente</button></p>}
      {error && !fieldOnly && <p className="fiscal-alert fiscal-alert--error" role="alert"><AlertCircle size={17} />{error}</p>}
      {message && <p className="fiscal-alert fiscal-alert--success" role="status"><ShieldCheck size={17} />{message}</p>}
      {mode === 'fator-r' ? (companyId ? <FatorRCalculator key={companyId} companyId={companyId} /> : null) : mode === 'series' ? <>
        {canManage && <section className="fiscal-card"><h2><Plus size={18} /> Nova série</h2>
          <p>A empresa precisa ter CPF/CNPJ e município preenchidos. Use uma série exclusiva deste sistema.</p>
          <form className="fiscal-form" onSubmit={createSeries} onChange={() => setTouched(true)}>
            <label>Ambiente<select value={seriesForm.environment} onChange={event => setSeriesForm(value => ({ ...value, environment: event.target.value as FiscalSeries['environment'] }))}><option value="HOMOLOGATION">Homologação</option><option value="PRODUCTION">Produção</option></select></label>
            <label>Série<input type="number" min="1" max="49999" required value={seriesForm.seriesNumber} onChange={event => setSeriesForm(value => ({ ...value, seriesNumber: event.target.value }))} /></label>
            <label>Próximo número da DPS<input type="text" inputMode="numeric" pattern="[1-9][0-9]{0,14}" required value={seriesForm.nextNumber} onChange={event => setSeriesForm(value => ({ ...value, nextNumber: event.target.value }))} /></label>
            {canChooseSeries && <label className="fiscal-check"><input type="checkbox" checked={seriesForm.isDefault} onChange={event => setSeriesForm(value => ({ ...value, isDefault: event.target.checked }))} />Usar como série padrão da empresa</label>}
            <button className="button button--primary" disabled={busy || !series.isSuccess || !profile.data?.taxId || !profile.data.cityIbgeCode}>Cadastrar série</button>
          </form>
          {profile.data && (!profile.data.taxId || !profile.data.cityIbgeCode) && <p className="fiscal-hint">Complete CPF/CNPJ e município em <Link to="/empresa">Empresa</Link> para cadastrar uma série.</p>}
        </section>}
        <section className="fiscal-card"><div className="fiscal-card__head"><h2>Séries cadastradas</h2><button type="button" onClick={() => series.refetch()} aria-label="Atualizar séries"><RefreshCw size={16} /></button></div>
          {series.isPending ? <p>Carregando séries...</p> : series.isError ? <p role="alert">Não foi possível carregar as séries.</p> : !series.data?.length ? <p>Nenhuma série cadastrada.</p> : <div className="fiscal-list">{series.data.map(row => <article className="fiscal-row fiscal-series-row" key={row.id}>
            <button type="button" className="fiscal-series-row__edit" disabled={!canManage || busy} onClick={() => setEditingSeries(row)}
              aria-label={`Editar série ${String(row.seriesNumber).padStart(5, '0')}`}>
              <strong>Série {String(row.seriesNumber).padStart(5, '0')}</strong>
              <span>{row.environment === 'PRODUCTION' ? 'Produção' : 'Homologação'} · {row.id === selectedSeriesId ? 'Padrão' : 'Opcional'} · {row.status === 'ACTIVE' ? 'Ativa' : 'Inativa'}</span>
              <small>Próximo número: {row.nextNumber} · Início: {row.initialNumber} · Município {row.municipalityIbgeCode}</small>
            </button>
            {canManage && <div className="fiscal-row__actions">
              <button type="button" className="fiscal-row__delete" disabled={busy} onClick={() => deleteSeries(row)}>Excluir</button>
            </div>}
          </article>)}</div>}
        </section>
        {editingSeries && <SeriesEditDialog companyId={editingSeries.companyId} seriesId={editingSeries.id}
          onClose={() => setEditingSeries(null)} onSaved={() => {
            const origin = editingSeries.companyId;
            setEditingSeries(null);
            setError('');
            setMessage('Série atualizada.');
            void queryClient.invalidateQueries({ queryKey: ['fiscal-series', origin] });
          }} />}
      </> : <>
        <div className="fiscal-note"><strong>Preenchimento sugerido.</strong> Os percentuais aplicados à venda ficam registrados nela. Na emissão, município, regime, retenções e dados oficiais precisarão ser conferidos.</div>
        {canManage && <section className="fiscal-card" id="fiscal-rule-form"><h2>{editingProfile ? `Nova revisão de ${editingProfile.name}` : 'Nova regra tributária'}</h2>
          <form className="fiscal-form fiscal-form--tax" onSubmit={saveRule} onChange={() => setTouched(true)}>
            {!editingProfile && <><label>Nome da regra<input required maxLength={160} value={name} onChange={event => setName(event.target.value)} placeholder="Ex.: Serviços da empresa" /></label>
              <label>Aplicar a<select value={scope} onChange={event => { setScope(event.target.value as TaxProfile['scope']); setServiceId(''); setMunicipality(''); }}><option value="COMPANY">Todos os serviços da empresa</option><option value="SERVICE" disabled={!canListServices}>Um serviço</option><option value="SERVICE_MUNICIPALITY" disabled={!canListServices}>Um serviço em um município</option></select></label>{!canListServices && <small className="field-hint">{PERMISSION_DENIED_MESSAGE}</small>}
              {scope !== 'COMPANY' && <label>Serviço<input value={serviceSearch} onChange={event => setServiceSearch(event.target.value)} placeholder="Buscar serviço" /><select required value={serviceId} disabled={!canListServices} onChange={event => setServiceId(event.target.value)}>{canListServices ? <><option value="">Selecione</option>{services.data?.items.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}</> : <option value={serviceId}>Serviço desta regra</option>}</select></label>}
              {scope === 'SERVICE_MUNICIPALITY' && <label>Código IBGE do município<input required inputMode="numeric" pattern="[0-9]{7}" maxLength={7} value={municipality} onChange={event => setMunicipality(event.target.value)} /></label>}
              <label className="fiscal-check"><input type="checkbox" checked={isDefault} onChange={event => setIsDefault(event.target.checked)} />Aplicar automaticamente como padrão</label>
            </>}
            <label>Válida a partir de<input type="date" required value={revision.effectiveFrom} onChange={event => setRevision(value => ({ ...value, effectiveFrom: event.target.value }))} /></label>
            <div className="fiscal-form__rates">
              <div className="fiscal-field">
                <label>ISS (%)<input type="text" inputMode="decimal" aria-invalid={issError ? true : undefined} aria-describedby={issError ? `${formId}-iss-error` : undefined}
                  value={decimalToInput(revision.issRatePercent)} onChange={event => { clearIssue('issRatePercent'); setRevision(value => ({ ...value, issRatePercent: decimalFromInput(event.target.value) })); }} placeholder="Não sugerir" /></label>
                {issError && <small id={`${formId}-iss-error`} className="field-error" role="alert">{issError}</small>}
              </div>
              <div className="fiscal-field">
                <label>INSS (%)<input type="text" inputMode="decimal" disabled={inssBlocked} aria-invalid={inssError ? true : undefined}
                  aria-describedby={[`${formId}-inss-hint`, inssBlocked ? `${formId}-inss-blocked` : null, inssError ? `${formId}-inss-error` : null].filter(Boolean).join(' ')}
                  value={inssBlocked ? '' : decimalToInput(revision.inssRatePercent)} onChange={event => { clearIssue('inssRatePercent'); setRevision(value => ({ ...value, inssRatePercent: decimalFromInput(event.target.value) })); }} placeholder="Não sugerir" /></label>
                <small id={`${formId}-inss-hint`} className="field-hint">{INSS_HINT}</small>
                {inssError && <small id={`${formId}-inss-error`} className="field-error" role="alert">{inssError}</small>}
                {inssBlocked && <small id={`${formId}-inss-blocked`} className="field-hint">{INSS_BLOCKED_NOTE}</small>}
              </div>
              {meEpp && <div className="fiscal-field">
                <label>Alíquota do Simples (tributos aproximados)<input type="text" inputMode="decimal" aria-required="true" aria-invalid={simplesError ? true : undefined}
                  aria-describedby={simplesError ? `${formId}-simples-hint ${formId}-simples-error` : `${formId}-simples-hint`} placeholder="Ex.: 6,00"
                  value={decimalToInput(revision.simplesTotalTaxPercent)} onChange={event => { clearIssue('simplesTotalTaxPercent'); setRevision(value => ({ ...value, simplesTotalTaxPercent: decimalFromInput(event.target.value) })); }} /></label>
                <small id={`${formId}-simples-hint`} className="field-hint">{SIMPLES_TAX_HINT}</small>
                {simplesError && <small id={`${formId}-simples-error`} className="field-error" role="alert">{simplesError}</small>}
              </div>}
            </div>
            <div className="fiscal-field"><label>Retenção do ISS<select aria-describedby={`${formId}-iss-withholding-hint`} value={revision.issWithholdingSuggestion === null ? '' : revision.issWithholdingSuggestion ? 'yes' : 'no'} onChange={event => setRevision(value => ({ ...value, issWithholdingSuggestion: event.target.value === '' ? null : event.target.value === 'yes' }))}><option value="">Não sugerir</option><option value="yes">Sugerir ISS retido</option><option value="no">Sugerir sem retenção</option></select></label>
              <small id={`${formId}-iss-withholding-hint`} className="field-hint">{ISS_WITHHOLDING_HINT}</small></div>
            <div className="fiscal-field"><label>Observação<textarea maxLength={2000} rows={2} value={revision.notes ?? ''} onChange={event => setRevision(value => ({ ...value, notes: event.target.value || null }))} /></label></div>
            <div className="fiscal-form__actions">{editingProfile && <button type="button" className="button button--secondary" data-workspace-close onClick={cancelRevision}>Cancelar revisão</button>}<button className="button button--primary" disabled={busy || profile.isPending}>{editingProfile ? 'Salvar nova revisão' : 'Cadastrar regra'}</button></div>
          </form>
        </section>}
        <section className="fiscal-card"><div className="fiscal-card__head"><h2>Regras cadastradas</h2><button type="button" onClick={() => rules.refetch()} aria-label="Atualizar regras"><RefreshCw size={16} /></button></div>
          {rules.isPending ? <p>Carregando regras...</p> : rules.isError ? <p role="alert">Não foi possível carregar as regras.</p> : !rules.data?.length ? <p>Nenhuma regra tributária cadastrada.</p> : <div className="fiscal-list">{rules.data.map(row => <article className="fiscal-row list-item-open" key={row.id} onClick={openListItem}>
            <div><strong>{row.name}</strong><span>{row.scope === 'COMPANY' ? 'Empresa inteira' : row.scope === 'SERVICE' ? 'Serviço específico' : `Serviço no município ${row.municipalityIbgeCode}`} · {row.isDefault ? 'Padrão' : 'Manual'} · {row.status === 'ACTIVE' ? 'Ativa' : 'Inativa'}</span>
              <small>Revisão {row.revisions[0]?.revision ?? '-'} · Vigente desde {row.revisions[0]?.effectiveFrom ?? '-'}</small>
              <div className="fiscal-rate-tags">{[...rateFields, ['simplesTotalTaxPercent', 'Simples'] as [keyof TaxRevisionInput, string]].flatMap(([key, label]) => row.revisions[0]?.[key] === null || row.revisions[0]?.[key] === undefined ? [] : [<span key={key}>{label} {row.revisions[0][key]}%</span>])}</div></div>
            {canManage && <div className="fiscal-row__actions"><button type="button" disabled={busy} data-row-open onClick={() => editRule(row)}>Nova revisão</button>
              {row.status === 'ACTIVE' && !row.isDefault && <button type="button" disabled={busy} onClick={() => void run(() => api.updateTaxProfile(companyId, row.id, { expectedVersion: row.version, isDefault: true }), 'Regra padrão atualizada.')}>Tornar padrão</button>}
              <button type="button" disabled={busy} onClick={() => void run(() => api.updateTaxProfile(companyId, row.id, { expectedVersion: row.version, status: row.status === 'ACTIVE' ? 'INACTIVE' : 'ACTIVE' }), 'Situação da regra atualizada.')}>{row.status === 'ACTIVE' ? 'Inativar' : 'Ativar'}</button></div>}
          </article>)}</div>}
        </section>
      </>}
    </main>
  </WorkspaceLayout>;
}
