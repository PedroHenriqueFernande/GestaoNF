import { useEffect, useMemo, useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useParams } from 'react-router';
import { AlertCircle, ArrowLeft, ArrowRight, BarChart3, ChevronLeft, ChevronRight, Download, FileDown, RefreshCw } from 'lucide-react';
import { REPORT_OPTION_PERMISSION, reportExportPermission } from '@gestaonf/permissions';
import { api, ApiError, type Company, type CompanyScopeParam, type ReportFilters, type ReportOptionField, type ReportResult, type User } from '../../api/client';
import { CompanyFilter } from '../../components/CompanyFilter';
import { refreshCompanyAccess } from '../../components/company-access-refresh';
import { resolveCompanyScope, useCompanyFilter, type CompanySelection } from '../../components/company-filter';
import { countAppliedFilters, FilterButton, FilterPanel, useFilterPanel } from '../../components/FilterPanel';
import { WorkspaceLayout } from '../../components/WorkspaceLayout';
import { money, monthPeriod, reportDate, reportEligibleCompanies, reportPreferenceCompanyIds, statusLabels, visibleReportsIn, type ReportDefinition } from './report-definitions';
import { saveBlob, reportPdfFilename } from '../support/download';
import './reports.css';

type CompanyFilterState = ReturnType<typeof useCompanyFilter>;
const ENTITY_FILTERS = ['customerId', 'serviceId', 'assignedUserId'] as const;
const withoutEntities = (filters: ReportFilters): ReportFilters => Object.fromEntries(Object.entries(filters).filter(([key]) => !(ENTITY_FILTERS as readonly string[]).includes(key)));
const withoutFields = (filters: ReportFilters, fields: readonly string[]): ReportFilters => Object.fromEntries(Object.entries(filters).filter(([key]) => !fields.includes(key)));

export function ReportsPage({ user }: { user: User }) {
  const client = useQueryClient(), { type: slug } = useParams();
  const companies = useQuery({ queryKey: ['companies'], queryFn: api.companies });
  const all = companies.data;
  const logout = useMutation({ mutationFn: api.logout, onSuccess: () => { client.clear(); window.location.assign('/relatorios'); } });
  const visible = all ? visibleReportsIn(all) : [];
  const definition = visible.find(report => report.slug === slug);
  const eligible = slug && all ? (definition ? reportEligibleCompanies(all, definition.type) : []) : undefined;
  const preferenceIds = useMemo(() => all ? reportPreferenceCompanyIds(all) : undefined, [all]);
  const companyFilter = useCompanyFilter(user.id, 'reports', eligible, 'consolidated', preferenceIds);
  const layoutScope = slug ? companyFilter.scope : all ? resolveCompanyScope('ALL', all.filter(company => preferenceIds?.has(company.id)), 'consolidated') : undefined;
  return <WorkspaceLayout user={user} companies={all} supportCompanyId={layoutScope?.kind === 'single' ? layoutScope.companyId : undefined} onLogout={() => logout.mutate()} loggingOut={logout.isPending}>
    <main id="workspace-main" className="reports-main" tabIndex={-1}>
      {!slug ? <>
        <h1 className="sr-only">Relatórios</h1>
        <section className="reports-grid" aria-label="Relatórios disponíveis">{!all ? <p className="reports-state" role="status">Carregando relatórios...</p> : !visible.length ? <p className="reports-state">Nenhum relatório disponível para o seu usuário.</p> : visible.map(({ slug, title, description, icon: Icon, catalog }) => <Link className="report-card" key={slug} to={`/relatorios/${slug}`}><span className="report-card__icon"><Icon size={23} /></span><div><h2>{title}</h2><p>{description}</p></div><span className="report-card__footer">{catalog ? 'Consultar e exportar CSV' : 'Ver relatório'}<ArrowRight size={16} /></span></Link>)}</section>
      </> : !all ? <div className="reports-state" role="status"><RefreshCw className="is-spinning" size={22} />Carregando relatório...</div>
        : !definition ? <div className="reports-state"><AlertCircle size={25} /><h1>Relatório não encontrado</h1><Link to="/relatorios">Voltar aos relatórios</Link></div>
        : <ReportDetail key={definition.type} user={user} definition={definition} companies={all} eligible={eligible ?? []} companyFilter={companyFilter} />}
    </main>
  </WorkspaceLayout>;
}

function ReportDetail({ user, definition: d, companies, eligible, companyFilter }: { user: User; definition: ReportDefinition; companies: Company[]; eligible: Company[]; companyFilter: CompanyFilterState }) {
  const queryClient = useQueryClient();
  const { scope } = companyFilter;
  const scopeKey = scope.kind === 'none' ? 'none' : scope.key;
  const scopeIds = scope.kind === 'all' ? scope.companyIds : scope.kind === 'single' ? [scope.companyId] : [];
  const scopeParam: CompanyScopeParam = scope.kind === 'single' ? { companyIds: scope.companyId } : { companies: 'all' };
  const scopeCompanies = companies.filter(company => scopeIds.includes(company.id));
  const scopeLabel = scope.kind === 'all' ? 'Todas as empresas' : scope.kind === 'single' ? scopeCompanies[0]?.tradeName ?? 'Empresa indisponível' : '';
  const browserZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const singleCompanyId = scope.kind === 'single' ? scope.companyId : '';
  // O mês inicial segue o fuso da empresa única; em Todas, o do navegador. O backend interpreta o período por empresa.
  const profile = useQuery({ queryKey: ['company', singleCompanyId], queryFn: () => api.company(singleCompanyId), enabled: !d.catalog && !!singleCompanyId });
  const zone = scope.kind === 'all' ? browserZone : profile.data?.timezone;
  const filterPanel = useFilterPanel();
  const [initial, setInitial] = useState<ReportFilters>();
  const [draft, setDraft] = useState<ReportFilters>({ status: 'ALL'}), [applied, setApplied] = useState<ReportFilters>();
  const [draftCompany, setDraftCompany] = useState<CompanySelection>();
  const [cursors, setCursors] = useState<Array<string | undefined>>([undefined]);
  const [baseline, setBaseline] = useState({ key: scopeKey, ids: scopeIds });
  if (!initial && scope.kind !== 'none' && (d.catalog || zone)) {
    const first: ReportFilters = { status: 'ALL', ...(d.catalog ? {} : monthPeriod(zone ?? browserZone)) };
    setInitial(first); setDraft(first); setApplied(first);
  }
  if (scope.kind !== 'none' && baseline.key !== scopeKey) {
    // Escopo efetivo novo: reinicia a paginação e mantém clientes, serviços e responsáveis somente se o novo conjunto contém o anterior.
    setBaseline({ key: scopeKey, ids: scopeIds }); setCursors([undefined]);
    if (!baseline.ids.every(id => scopeIds.includes(id))) { setDraft(withoutEntities); setApplied(current => current && withoutEntities(current)); }
  }
  const cursor = cursors.at(-1);
  const result = useQuery({
    queryKey: ['report-overview', user.id, scopeKey, d.type, applied, cursor],
    queryFn: () => api.reportOverview(scopeParam, d.type, { ...applied, limit: 25, cursor }),
    enabled: scope.kind !== 'none' && !!applied,
  });
  const scopeError = !result.isFetching && result.error instanceof ApiError
    && (result.error.status === 403 || (result.error.status === 400 && result.error.code === 'REPORT_CURSOR_INVALID')) ? result.error : undefined;
  useEffect(() => {
    if (!scopeError) return;
    if (scopeError.code === 'REPORT_CURSOR_INVALID') {
      // O cursor pertence ao conjunto autorizado anterior: a tentativa seguinte volta à primeira página.
      setCursors([undefined]);
      void queryClient.invalidateQueries({ queryKey: ['report-overview', user.id, scopeKey], refetchType: 'none' });
    }
    companyFilter.revokeSelection(scopeError);
  }, [scopeError, companyFilter.revokeSelection, queryClient, user.id, scopeKey]);
  // Cliente, serviço ou responsável que deixou de valer para o escopo (acesso revogado): o código estável evita tratar a mensagem como erro técnico.
  const filterError = !result.isFetching && result.error instanceof ApiError && result.error.status === 400 && result.error.code === 'REPORT_FILTER_OUT_OF_SCOPE' ? result.error : undefined;
  const [validation, setValidation] = useState(''), [filterNotice, setFilterNotice] = useState('');
  const fieldLabel = (field: string) => field === 'customerId' ? 'Cliente' : field === 'serviceId' ? 'Serviço' : d.type === 'closed-services' || d.type === 'service-receipts' ? 'Lançado por' : 'Responsável';
  const dropFilters = (fields: readonly string[]) => {
    setDraft(current => withoutFields(current, fields)); setApplied(current => current && withoutFields(current, fields)); setCursors([undefined]);
    setFilterNotice(`${fields.map(fieldLabel).join(', ')}: o filtro não está mais disponível nas empresas selecionadas e foi removido.`);
  };
  const exportKey = reportExportPermission(d.type);
  const catalogType = d.type === 'customers' || d.type === 'service-catalog' ? d.type : undefined;
  const resultCompanies = companies.filter(company => (result.data?.companyIds ?? scopeIds).includes(company.id));
  const someCanExport = scopeCompanies.some(company => company.permissions.includes(exportKey));
  const canExport = resultCompanies.length > 0 && resultCompanies.every(company => company.permissions.includes(exportKey));
  const onExportError = (error: Error) => {
    if (error instanceof ApiError && error.code === 'REPORT_SCOPE_CHANGED') {
      void refreshCompanyAccess(queryClient, error);
      void queryClient.invalidateQueries({ queryKey: ['report-overview', user.id] });
    }
  };
  const csv = useMutation({ mutationFn: ({ type, version }: { type: 'customers' | 'service-catalog'; version: string }) => api.reportOverviewCsv(scopeParam, type, applied ?? {}, version), onError: onExportError, onSuccess: (blob) => {
    const url = URL.createObjectURL(blob), a = document.createElement('a'); a.href = url; a.download = `${d.slug}-${scope.kind === 'single' ? scope.companyId.slice(0, 8) : 'todas'}.csv`; document.body.appendChild(a); a.click(); a.remove(); window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  } });
  const pdf = useMutation({ mutationFn: (version: string) => api.reportOverviewPdf(scopeParam, d.type, applied ?? {}, version), onError: onExportError, onSuccess: (blob) => saveBlob(blob, reportPdfFilename(d.type, applied?.from, applied?.to)) });
  const { reset: resetCsv } = csv, { reset: resetPdf } = pdf;
  useEffect(() => { resetCsv(); resetPdf(); }, [scopeKey, resetCsv, resetPdf]);
  function apply(event: FormEvent) {
    event.preventDefault();
    if ((!!draft.from !== !!draft.to) || (!d.catalog && (!draft.from || !draft.to))) { setValidation('Informe a data inicial e a data final.'); return; }
    if (draft.from && draft.to) {
      const span = (Date.parse(draft.to) - Date.parse(draft.from)) / 86400000;
      if (span < 0 || span >= 366) { setValidation('Escolha um período de até 366 dias, com início anterior ao fim.'); return; }
    }
    // Só uma escolha explícita de Empresa grava a preferência; trocar outros campos mantém a lembrada.
    if (draftCompany !== undefined) { companyFilter.setSelection(draftCompany); setDraftCompany(undefined); }
    setValidation(''); setFilterNotice(''); csv.reset(); pdf.reset(); setApplied(Object.fromEntries(Object.entries(draft).filter(([, v]) => v !== ''))); setCursors([undefined]);
  }
  function clear() {
    companyFilter.setSelection('ALL'); setDraftCompany(undefined);
    if (initial) { setDraft(initial); setApplied(initial); }
    setCursors([undefined]); setValidation(''); csv.reset(); pdf.reset();
  }
  const update = (key: keyof ReportFilters, value: string) => setDraft(old => ({ ...old, [key]: value }));
  const canFilterBy = (field: ReportOptionField) => scopeCompanies.some(company => company.permissions.includes(REPORT_OPTION_PERMISSION[field]));
  const offeredField = (field: ReportOptionField) => field === 'customerId' ? d.type === 'closed-services' || d.type === 'service-receipts'
    : field === 'serviceId' ? d.type === 'closed-services' || !!d.crm : !d.catalog;
  useEffect(() => {
    if (!filterError) return;
    const field = filterError.details?.field;
    const fields: readonly string[] = typeof field === 'string' && (ENTITY_FILTERS as readonly string[]).includes(field) ? [field] : ENTITY_FILTERS;
    // Revalida as empresas uma única vez por erro e descarta só o filtro recusado; falha na revalidação não impede o descarte, pois o servidor já recusou o filtro.
    const finish = () => dropFilters(fields);
    void refreshCompanyAccess(queryClient, filterError).then(finish, finish);
  }, [filterError, queryClient]);
  const lostFields = scope.kind === 'none' || !scopeCompanies.length ? [] : ENTITY_FILTERS.filter(field => (applied?.[field] || draft[field]) && !(offeredField(field) && canFilterBy(field)));
  useEffect(() => { if (lostFields.length) dropFilters(lostFields); },
  [lostFields.join(',')]);
  const optionProps = { userId: user.id, scopeKey, scopeParam, type: d.type, disambiguate: scopeCompanies.length > 1 };
  const searchPlaceholder = d.type === 'meetings' ? 'Nome do lead' : d.catalog ? 'Nome, código ou contato' : 'Cliente, lead, pedido ou negociação';
  const summary = result.data?.summary;
  const total = Number(summary?.[d.rate ? d.type === 'loss-rate' ? 'lost' : 'disqualified' : d.type === 'lead-entries' ? 'entries' : d.type === 'closed-services' ? 'saleCount' : d.type === 'service-receipts' ? 'movementCount' : 'total'] ?? 0);
  const waiting = scope.kind !== 'none' && !applied;
  const fallbackZone = result.data?.timezone ?? browserZone;
  const rowZone = (row: { rowTimezone?: string }) => row.rowTimezone ?? fallbackZone;
  return <>
    {companyFilter.announcement && <p role="status">{companyFilter.announcement}</p>}
    {filterNotice && <p role="status">{filterNotice}</p>}
    <Link className="reports-back" to="/relatorios"><ArrowLeft size={15} />Todos os relatórios</Link>
    <header className="reports-header"><div><span className="eyebrow">{d.catalog ? 'CADASTROS' : d.crm || d.type === 'meetings' ? 'RELACIONAMENTO' : 'VENDAS E RECEBIMENTOS'}</span><div className="reports-title-row"><h1>{d.title}</h1><FilterButton control={filterPanel} count={countAppliedFilters(applied ?? {}, initial ?? {}) + (companyFilter.filterSelection === 'ALL' ? 0 : 1)} /></div><p>{d.description}</p></div><div className="reports-actions"><button className="button button--secondary" aria-label="Atualizar relatório" disabled={result.isFetching || scope.kind === 'none'} onClick={() => result.refetch()}><RefreshCw size={16} className={result.isFetching ? 'is-spinning' : ''} /></button>{(pdf.isError || csv.isError) && <span role="alert" className="reports-pdf-error">{(pdf.error ?? csv.error)?.message}</span>}{someCanExport && !canExport && !!result.data && <span className="reports-export-note" role="status">Exportação indisponível: falta permissão em uma ou mais empresas consultadas. Escolha uma empresa que permita exportar.</span>}{someCanExport && <button className="button button--secondary" disabled={!canExport || pdf.isPending || !result.data} onClick={() => result.data && pdf.mutate(result.data.scopeVersion)}><FileDown size={16} />{pdf.isPending ? 'Gerando PDF...' : 'Exportar PDF'}</button>}{someCanExport && catalogType && <button className="button button--primary" disabled={!canExport || csv.isPending || !result.data} onClick={() => result.data && csv.mutate({ type: catalogType, version: result.data.scopeVersion })}><Download size={16} />{csv.isPending ? 'Exportando...' : 'Exportar CSV'}</button>}</div></header>
    <FilterPanel control={filterPanel} standalone><div className="reports-filters"><form onSubmit={apply}>
      <CompanyFilter className="reports-option" companies={eligible} value={draftCompany ?? companyFilter.filterSelection} onChange={setDraftCompany} hideWhenSingle />
      <label>De<input type="date" value={draft.from ?? ''} onChange={e => update('from', e.target.value)} required={!d.catalog} /></label><label>Até<input type="date" value={draft.to ?? ''} onChange={e => update('to', e.target.value)} required={!d.catalog} /></label>
      <label className="reports-search">Buscar<input type="search" maxLength={200} placeholder={searchPlaceholder} value={draft.search ?? ''} onChange={e => update('search', e.target.value)} /></label>
      {(d.type === 'closed-services' || d.type === 'service-receipts') && canFilterBy('customerId') && <OptionFilter {...optionProps} field="customerId" label="Cliente" value={draft.customerId} onChange={v => update('customerId', v)} />}
      {(d.type === 'closed-services' || d.crm) && canFilterBy('serviceId') && <OptionFilter {...optionProps} field="serviceId" label="Serviço" value={draft.serviceId} onChange={v => update('serviceId', v)} />}
      {!d.catalog && canFilterBy('assignedUserId') && <OptionFilter {...optionProps} field="assignedUserId" label={d.type === 'closed-services' || d.type === 'service-receipts' ? 'Lançado por' : 'Responsável'} value={draft.assignedUserId} onChange={v => update('assignedUserId', v)} />}
      {(d.catalog || d.type === 'meetings') && <label>Situação<select value={draft.status ?? 'ALL'} onChange={e => update('status', e.target.value)}><option value="ALL">Todas</option>{(d.catalog ? ['ACTIVE', 'INACTIVE'] : ['SCHEDULED', 'COMPLETED', 'CANCELED', 'NO_SHOW']).map(s => <option key={s} value={s}>{statusLabels[s]}</option>)}</select></label>}
      {d.type === 'service-receipts' && <label>Forma de recebimento<select value={draft.paymentMethod ?? ''} onChange={e => update('paymentMethod', e.target.value)}><option value="">Todas</option>{['PIX', 'CASH', 'CREDIT_CARD', 'DEBIT_CARD', 'BOLETO', 'TRANSFER', 'OTHER'].map(s => <option key={s} value={s}>{statusLabels[s]}</option>)}</select></label>}
      {d.crm && <><label>Canal<select value={draft.captureKind ?? ''} onChange={e => update('captureKind', e.target.value)}><option value="">Todos</option>{['MANUAL', 'FORM', 'META_ADS', 'GOOGLE_ADS', 'IMPORT', 'NERO', 'API'].map(s => <option key={s} value={s}>{statusLabels[s]}</option>)}</select></label><label>Origem (UTM)<input value={draft.utmSource ?? ''} onChange={e => update('utmSource', e.target.value)} maxLength={200} placeholder="Ex.: instagram" /></label><label>Campanha (UTM)<input value={draft.utmCampaign ?? ''} onChange={e => update('utmCampaign', e.target.value)} maxLength={200} /></label><label>Referência do formulário<input value={draft.sourceFormReference ?? ''} onChange={e => update('sourceFormReference', e.target.value)} maxLength={200} /></label></>}
      <div className="reports-filter-actions"><button className="button button--secondary" type="button" onClick={clear}>Limpar</button><button className="button button--primary" type="submit">Aplicar filtros</button></div>
    </form>{validation && <p className="reports-error" role="alert">{validation}</p>}</div></FilterPanel>
    {companyFilter.revalidationBlocked ? <div className="reports-state" role="alert"><AlertCircle size={24} /><p>Não foi possível validar o acesso das empresas.</p><button type="button" className="button button--secondary" onClick={companyFilter.retryScope}>Tentar novamente</button></div>
      : !d.catalog && scope.kind === 'single' && profile.isError ? <div className="reports-state" role="alert"><p>Não foi possível carregar a empresa.</p><button className="button button--secondary" onClick={() => profile.refetch()}>Tentar novamente</button></div>
      : waiting || scope.kind === 'none' || result.isPending || filterError ? <div className="reports-state" role="status"><RefreshCw className="is-spinning" size={22} />Consultando dados...</div>
      : result.isError ? <div className="reports-state" role="alert"><AlertCircle size={24} /><p>{result.error.message}</p><button className="button button--secondary" onClick={() => result.refetch()}>Tentar novamente</button></div>
      : <>
        <ReportMetrics definition={d} result={result.data} />
        <div className="reports-context"><span>{applied?.from && applied.to ? `${reportDate(applied.from, fallbackZone)} a ${reportDate(applied.to, fallbackZone)}` : 'Todos os cadastros'} · {result.data.visibility === 'ASSIGNED' ? 'Seus registros atribuídos' : scopeLabel}</span><span>Atualizado em {reportDate(result.data.generatedAt, fallbackZone, true)}</span></div>
        {d.rate && <p className="reports-note">Percentual sobre negociações ganhas, perdidas ou desqualificadas no período. Cada negociação entra uma vez, pela última decisão até o fim do período.</p>}
        {d.type === 'closed-services' && applied?.serviceId && <p className="reports-note">O total considera os itens do serviço selecionado. Recebimentos e pendências são registrados por venda.</p>}
        <section className="reports-ledger" aria-label="Detalhes do relatório"><div className="reports-ledger__title"><h2>{d.rate ? d.type === 'loss-rate' ? 'Negociações perdidas' : 'Negociações desqualificadas' : 'Detalhes'}</h2><span>{total.toLocaleString('pt-BR')} registros</span></div>
          {!result.data.items.length ? <div className="reports-state"><BarChart3 size={29} /><h3>Nenhum registro neste filtro</h3><p>Ajuste o período ou os filtros para consultar outros resultados.</p></div> : <div className="reports-table-scroll"><table><thead><tr>{d.columns.map(c => <th key={c.key} className={c.format === 'money' ? 'reports-money' : ''}>{c.label}</th>)}</tr></thead><tbody>{result.data.items.map(row => <tr key={row.id}>{d.columns.map(c => <td key={c.key} className={c.format === 'money' ? 'reports-money' : ''}>{cell(row[c.key], c.format, rowZone(row))}</td>)}</tr>)}</tbody></table></div>}
          <footer className="reports-pagination"><span>{result.data.items.length ? `${(cursors.length - 1) * 25 + 1}–${(cursors.length - 1) * 25 + result.data.items.length} de ${total}` : '0 registros'}</span><div><button aria-label="Página anterior" disabled={cursors.length === 1 || result.isFetching} onClick={() => setCursors(old => old.slice(0, -1))}><ChevronLeft size={17} /></button><span>Página {cursors.length}</span><button aria-label="Próxima página" disabled={!result.data.nextCursor || result.isFetching} onClick={() => setCursors(old => [...old, result.data.nextCursor!])}><ChevronRight size={17} /></button></div></footer>
        </section>
      </>}
  </>;
}

function OptionFilter({ userId, scopeKey, scopeParam, type, disambiguate, field, label, value, onChange }: { userId: string; scopeKey: string; scopeParam: CompanyScopeParam; type: ReportDefinition['type']; disambiguate: boolean; field: ReportOptionField; label: string; value?: string; onChange: (v: string) => void }) {
  const [search, setSearch] = useState(''), [term, setTerm] = useState(''), [selectedName, setSelectedName] = useState('Selecionado');
  useEffect(() => { const timer = window.setTimeout(() => setTerm(search), 250); return () => window.clearTimeout(timer); }, [search]);
  const options = useQuery({ queryKey: ['report-options', userId, scopeKey, type, field, term], queryFn: () => api.reportOverviewOptions(scopeParam, type, field, term) });
  // Cadastros de empresas diferentes podem ter o mesmo nome: a empresa distingue as opções em Todas.
  const optionLabel = (option: { name: string; companyName?: string }) => disambiguate && option.companyName ? `${option.name} — ${option.companyName}` : option.name;
  return <div className="reports-option"><label htmlFor={`report-${field}`}>{label}</label><input aria-label={`Buscar ${label.toLowerCase()} para filtro`} placeholder={`Buscar ${label.toLowerCase()}`} value={search} onChange={e => setSearch(e.target.value)} maxLength={100} /><select id={`report-${field}`} value={value ?? ''} onChange={e => { setSelectedName(e.target.selectedOptions[0].text); onChange(e.target.value); }}><option value="">Todos</option>{value && !options.data?.items.some(o => o.id === value) && <option value={value}>{selectedName}</option>}{options.data?.items.map(o => <option key={o.id} value={o.id}>{optionLabel(o)}</option>)}</select>{options.isError && <small role="alert">Não foi possível carregar as opções.</small>}</div>;
}

function ReportMetrics({definition:d,result}:{definition:ReportDefinition;result:Pick<ReportResult,'summary'>}) {
  const s=result.summary;
  const metrics:Array<[string,ReactNode]>=d.type==='closed-services' ? [['Total contratado',money(s.contractedAmount)],['Pedidos confirmados',s.saleCount],...(s.receivedAmount!==null ? [['Recebido dessas vendas',money(s.receivedAmount)],['Pendente dessas vendas',money(s.pendingAmount)]] as Array<[string,ReactNode]> : [])]
    : d.type==='service-receipts' ? [['Recebido líquido',money(s.netAmount)],['Recebimentos',money(s.grossAmount)],['Estornos',money(s.reversedAmount)],['Movimentos',s.movementCount]]
    : d.type==='lead-entries' ? [['Entradas no CRM',s.entries],['Leads únicos',s.uniqueLeads]]
    : d.catalog ? [['Total de cadastros',s.total],['Ativos',s.active],['Inativos',s.inactive]]
    : d.type==='meetings' ? [['Reuniões realizadas',s.completed],['Total agendado',s.total],['A realizar',s.scheduled],['Canceladas',s.canceled],['Não compareceu',s.noShow]]
    : [['Taxa no período',s.rate==null ? 'Sem base para cálculo' : `${Number(s.rate).toLocaleString('pt-BR',{maximumFractionDigits:2})}%`],[d.type==='loss-rate'?'Perdidas':'Desqualificadas',d.type==='loss-rate'?s.lost:s.disqualified],['Negociações encerradas',s.decisions],['Ganhas',s.won]];
  return <section className="reports-metrics" aria-label="Resumo do relatório">{metrics.map(([label,value],i)=><div key={label} className={i===0?'is-primary':''}><span>{label}</span><strong>{value??0}</strong></div>)}</section>;
}

function cell(value:unknown,format:ReportDefinition['columns'][number]['format'],timezone:string):ReactNode {
  if(value==null || value==='') return <span className="reports-muted">-</span>;
  if(format==='money') return money(value);
  if(format==='date' || format==='instant') return reportDate(value,timezone,format==='instant');
  if(format==='status') return <span className={`reports-badge ${['REVERSAL','LOST','DISQUALIFIED','CANCELED','NO_SHOW'].includes(String(value))?'is-negative':''}`}>{statusLabels[String(value)]??String(value)}</span>;
  if(format==='items' && Array.isArray(value)) return <details className="reports-items"><summary>{value.length===1?String(value[0].name):`${value.length} serviços`}</summary>{value.map(item=><div key={item.id}><strong>{String(item.name)}</strong><span>{Number(item.quantity).toLocaleString('pt-BR')} × {money(item.unitPrice)} · {money(item.totalAmount)}</span></div>)}</details>;
  return String(value);
}
