import { useEffect, useState, type FormEvent } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from 'react-router';
import { AlertCircle, Plus, RefreshCw, ShieldCheck } from 'lucide-react';
import { canOpenScreen, PERMISSION_DENIED_MESSAGE } from '@gestaonf/permissions';
import { api, ApiError, type FiscalSeries, type TaxProfile, type TaxRevisionInput, type User } from '../../api/client';
import { CompanyFilter } from '../../components/CompanyFilter';
import { useCompanyFilter, type CompanySelection } from '../../components/company-filter';
import { WorkspaceLayout } from '../../components/WorkspaceLayout';
import { openListItem } from '../../utils/open-list-item';
import { anyCompanyCanOpen, permissionView, usePermissions } from '../permissions/usePermissions';
import { SeriesEditDialog } from './SeriesEditDialog';
import './fiscal.css';

const today = () => new Intl.DateTimeFormat('sv-SE', { year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
const blankRevision = (): TaxRevisionInput => ({ effectiveFrom: today(), issRatePercent: null, pisRatePercent: null,
  cofinsRatePercent: null, csllRatePercent: null, irRatePercent: null, inssRatePercent: null,
  issWithholdingSuggestion: null, notes: null });
const rateFields: Array<[keyof TaxRevisionInput, string]> = [
  ['issRatePercent', 'ISS (%)'], ['pisRatePercent', 'PIS (%)'], ['cofinsRatePercent', 'COFINS (%)'],
  ['csllRatePercent', 'CSLL (%)'], ['irRatePercent', 'IRRF (%)'], ['inssRatePercent', 'INSS (%)'],
];

export function FiscalPage({ user, mode }: { user: User; mode: 'series' | 'tax' }) {
  const queryClient = useQueryClient();
  const screen = mode === 'series' ? 'fiscal-series' : 'fiscal-tax';
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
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
    setError(''); setMessage(''); setEditingProfile(null); setTouched(false);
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
  const logout = useMutation({ mutationFn: api.logout, onSuccess: () => { queryClient.clear(); window.location.assign('/Clientes'); } });
  const accessError = [profile.error, series.error, rules.error].find(cause => cause instanceof ApiError && cause.status === 403);
  useEffect(() => { if (accessError) companyFilter.revokeSelection(accessError); }, [accessError, companyFilter.revokeSelection]);
  function changeCompany(next: CompanySelection) {
    if (busy || (next !== 'ALL' && next.companyId === companyId)) return;
    if (touched && !window.confirm('Há dados preenchidos que ainda não foram salvos. Trocar de empresa descarta esse rascunho. Continuar?')) return;
    companyFilter.setSelection(next);
  }

  async function run(action: () => Promise<unknown>, success: string) {
    setBusy(true); setError(''); setMessage('');
    try {
      await action();
      setTouched(false);
      await Promise.all([queryClient.invalidateQueries({ queryKey: ['fiscal-series', companyId] }),
        queryClient.invalidateQueries({ queryKey: ['fiscal-tax', companyId] })]);
      setMessage(success);
    } catch (cause) { setError(cause instanceof Error ? cause.message : 'Não foi possível salvar. Tente novamente.'); }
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
    void run(async () => {
      if (editingProfile) {
        await api.addTaxRevision(companyId, editingProfile.id, { ...revision, expectedVersion: editingProfile.version });
      } else {
        await api.createTaxProfile(companyId, { name: name.trim(), scope, serviceId: scope === 'COMPANY' ? null : serviceId,
          municipalityIbgeCode: scope === 'SERVICE_MUNICIPALITY' ? municipality : null, isDefault, revision });
      }
      setEditingProfile(null); setName(''); setRevision(blankRevision()); setScope('COMPANY'); setServiceId(''); setMunicipality('');
    }, editingProfile ? 'Nova revisão tributária registrada.' : 'Regra tributária cadastrada.');
  }

  /** Cancelar devolve o formulário ao estado de nova regra: sem nome, escopo ou valores herdados e sem rascunho a proteger. */
  function cancelRevision() {
    setEditingProfile(null); setName(''); setScope('COMPANY'); setServiceId(''); setServiceSearch(''); setMunicipality(''); setIsDefault(true); setRevision(blankRevision()); setTouched(false);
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
      pisRatePercent: current.pisRatePercent, cofinsRatePercent: current.cofinsRatePercent,
      csllRatePercent: current.csllRatePercent, irRatePercent: current.irRatePercent,
      inssRatePercent: current.inssRatePercent, issWithholdingSuggestion: current.issWithholdingSuggestion, notes: current.notes });
    document.getElementById('fiscal-rule-form')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  return <WorkspaceLayout user={user} companies={companies.data} operationCompanyId={companyId}
    supportCompanyId={companyId || undefined} onLogout={() => logout.mutate()} loggingOut={logout.isPending} className="fiscal-workspace">
    <main id="workspace-main" className="fiscal-page" tabIndex={-1}>
      <h1 className="sr-only">{mode === 'series' ? 'Séries e numeração' : 'Controle de tributação'}</h1>
      <nav className="fiscal-tabs" aria-label="Seções fiscais">{anyCompanyCanOpen(companies.data ?? [], 'fiscal-series') && <Link to="/fiscal/series" aria-current={mode === 'series' ? 'page' : undefined}>Séries e numeração</Link>}{anyCompanyCanOpen(companies.data ?? [], 'fiscal-tax') && <Link to="/fiscal/tributacao" aria-current={mode === 'tax' ? 'page' : undefined}>Controle de tributação</Link>}</nav>
      {companyFilter.announcement && <p role="status">{companyFilter.announcement}</p>}
      {companies.isError && <p className="fiscal-alert fiscal-alert--error" role="alert"><AlertCircle size={17} />Não foi possível carregar as empresas. <button type="button" onClick={() => companies.refetch()}>Tentar novamente</button></p>}
      <div className="fiscal-company"><CompanyFilter mode="single" companies={eligible ?? []} value={companyFilter.filterSelection} onChange={changeCompany} disabled={busy || !eligible?.length} /></div>
      {companyFilter.revalidationBlocked && <p className="fiscal-alert fiscal-alert--error" role="alert"><AlertCircle size={17} />Não foi possível validar o acesso das empresas. <button type="button" onClick={companyFilter.retryScope}>Tentar novamente</button></p>}
      {error && <p className="fiscal-alert fiscal-alert--error" role="alert"><AlertCircle size={17} />{error}</p>}
      {message && <p className="fiscal-alert fiscal-alert--success" role="status"><ShieldCheck size={17} />{message}</p>}
      {mode === 'series' ? <>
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
              {canChooseSeries && isAvailableSeries(row) && row.id !== selectedSeriesId && <button type="button" disabled={busy} onClick={() => void run(() => api.selectFiscalSeries(companyId, row.id, row.version), 'Série padrão da empresa atualizada.')}>Usar esta série na emissão</button>}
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
            <div className="fiscal-form__rates">{rateFields.map(([key, label]) => <label key={key}>{label}<input type="number" min="0" max={key === 'issRatePercent' ? '5' : '100'} step="0.0001" value={revision[key] as string ?? ''} onChange={event => setRevision(value => ({ ...value, [key]: event.target.value || null }))} placeholder="Não sugerir" /></label>)}</div>
            <label>Retenção do ISS<select value={revision.issWithholdingSuggestion === null ? '' : revision.issWithholdingSuggestion ? 'yes' : 'no'} onChange={event => setRevision(value => ({ ...value, issWithholdingSuggestion: event.target.value === '' ? null : event.target.value === 'yes' }))}><option value="">Não sugerir</option><option value="yes">Sugerir ISS retido</option><option value="no">Sugerir sem retenção</option></select></label>
            <label>Observação<textarea maxLength={2000} rows={2} value={revision.notes ?? ''} onChange={event => setRevision(value => ({ ...value, notes: event.target.value || null }))} /></label>
            <div className="fiscal-form__actions">{editingProfile && <button type="button" className="button button--secondary" data-workspace-close onClick={cancelRevision}>Cancelar revisão</button>}<button className="button button--primary" disabled={busy}>{editingProfile ? 'Salvar nova revisão' : 'Cadastrar regra'}</button></div>
          </form>
        </section>}
        <section className="fiscal-card"><div className="fiscal-card__head"><h2>Regras cadastradas</h2><button type="button" onClick={() => rules.refetch()} aria-label="Atualizar regras"><RefreshCw size={16} /></button></div>
          {rules.isPending ? <p>Carregando regras...</p> : rules.isError ? <p role="alert">Não foi possível carregar as regras.</p> : !rules.data?.length ? <p>Nenhuma regra tributária cadastrada.</p> : <div className="fiscal-list">{rules.data.map(row => <article className="fiscal-row list-item-open" key={row.id} onClick={openListItem}>
            <div><strong>{row.name}</strong><span>{row.scope === 'COMPANY' ? 'Empresa inteira' : row.scope === 'SERVICE' ? 'Serviço específico' : `Serviço no município ${row.municipalityIbgeCode}`} · {row.isDefault ? 'Padrão' : 'Manual'} · {row.status === 'ACTIVE' ? 'Ativa' : 'Inativa'}</span>
              <small>Revisão {row.revisions[0]?.revision ?? '-'} · Vigente desde {row.revisions[0]?.effectiveFrom ?? '-'}</small>
              <div className="fiscal-rate-tags">{rateFields.flatMap(([key, label]) => row.revisions[0]?.[key] === null || row.revisions[0]?.[key] === undefined ? [] : [<span key={key}>{label} {row.revisions[0][key]}%</span>])}</div></div>
            {canManage && <div className="fiscal-row__actions"><button type="button" disabled={busy} data-row-open onClick={() => editRule(row)}>Nova revisão</button>
              {row.status === 'ACTIVE' && !row.isDefault && <button type="button" disabled={busy} onClick={() => void run(() => api.updateTaxProfile(companyId, row.id, { expectedVersion: row.version, isDefault: true }), 'Regra padrão atualizada.')}>Tornar padrão</button>}
              <button type="button" disabled={busy} onClick={() => void run(() => api.updateTaxProfile(companyId, row.id, { expectedVersion: row.version, status: row.status === 'ACTIVE' ? 'INACTIVE' : 'ACTIVE' }), 'Situação da regra atualizada.')}>{row.status === 'ACTIVE' ? 'Inativar' : 'Ativar'}</button></div>}
          </article>)}</div>}
        </section>
      </>}
    </main>
  </WorkspaceLayout>;
}
