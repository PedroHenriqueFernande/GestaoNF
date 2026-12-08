import { useEffect, useState } from 'react';
import { Link } from 'react-router';
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertCircle, Download, History, Send } from 'lucide-react';
import { canOpenScreen } from '@gestaonf/permissions';
import { api, ApiError, type User } from '../../api/client';
import { ActionToast, type ActionNotice } from '../../components/ActionToast';
import { CompanyFilter } from '../../components/CompanyFilter';
import { RegistrationDialog } from '../../components/RegistrationDialog';
import { useCompanyFilter } from '../../components/company-filter';
import { WorkspaceLayout } from '../../components/WorkspaceLayout';
import { permissionView } from '../permissions/usePermissions';
import { XmlDeliveryHistoryDialog } from './XmlDeliveryHistoryDialog';
import './fiscal.css';

const MONTHS = ['Janeiro', 'Fevereiro', 'Março', 'Abril', 'Maio', 'Junho', 'Julho', 'Agosto', 'Setembro', 'Outubro', 'Novembro', 'Dezembro'];
const pad = (value: number) => String(value).padStart(2, '0');
const label = (year: number, month: number) => `${pad(month)}/${year}`;
const notes = (count: number) => (count === 1 ? 'nota de produção autorizada' : 'notas de produção autorizadas');
function previousMonth() { const date = new Date(); date.setDate(1); date.setMonth(date.getMonth() - 1); return { year: date.getFullYear(), month: date.getMonth() + 1 }; }
const errorText = (error: unknown, fallback: string) => (error instanceof Error && error.message ? error.message : fallback);
const isAccessError = (error: unknown) => error instanceof ApiError && error.status === 403;

export function XmlDeliveryPage({ user }: { user: User }) {
  const queryClient = useQueryClient();
  const companies = useQuery({ queryKey: ['companies'], queryFn: api.companies });
  // Uma empresa por vez, só as que abrem esta tela, sem a opção Todas.
  const eligible = companies.data?.filter(item => canOpenScreen(permissionView(companies.data, item.id).viewer, 'fiscal-xml'));
  const companyFilter = useCompanyFilter(user.id, 'fiscal-xml', eligible, 'single');
  const companyId = companyFilter.scope.kind === 'single' ? companyFilter.scope.companyId : '';
  const canOpenCompany = !!companyId && canOpenScreen(permissionView(companies.data, companyId).viewer, 'company');
  const [notice, setNotice] = useState<ActionNotice | null>(null);
  const logout = useMutation({ mutationFn: api.logout, onSuccess: () => { queryClient.clear(); window.location.assign('/Clientes'); } });
  // O aviso sai sozinho depois da duração (o ActionToast só anima a saída quando a tela o retira).
  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(null), notice.duration ?? 5000);
    return () => window.clearTimeout(timer);
  }, [notice]);

  return <WorkspaceLayout user={user} companies={companies.data} operationCompanyId={companyId} supportCompanyId={companyId || undefined}
    onLogout={() => logout.mutate()} loggingOut={logout.isPending} className="fiscal-workspace">
    <main id="workspace-main" className="fiscal-page xml-page" tabIndex={-1}>
      <header className="xml-page__header">
        <div>
          <h1 className="xml-page__title">Envio de XML</h1>
          <p className="xml-page__lead">Baixe ou envie para a contabilidade os XMLs das NFS-e de produção autorizadas em cada mês.</p>
        </div>
        <div className="fiscal-company xml-page__company"><CompanyFilter mode="single" companies={eligible ?? []} value={companyFilter.filterSelection} onChange={companyFilter.setSelection} disabled={!eligible?.length} /></div>
      </header>
      {companyFilter.announcement && <p role="status">{companyFilter.announcement}</p>}
      {companies.isError && <p className="fiscal-alert fiscal-alert--error" role="alert"><AlertCircle size={17} />Não foi possível carregar as empresas. <button type="button" onClick={() => companies.refetch()}>Tentar novamente</button></p>}
      {companyFilter.revalidationBlocked && <p className="fiscal-alert fiscal-alert--error" role="alert"><AlertCircle size={17} />Não foi possível validar o acesso das empresas. <button type="button" onClick={companyFilter.retryScope}>Tentar novamente</button></p>}
      {companyId && <XmlDeliveryForm key={companyId} companyId={companyId} canOpenCompany={canOpenCompany} onAccessError={companyFilter.revokeSelection} onNotice={setNotice} />}
    </main>
    <ActionToast notice={notice} />
  </WorkspaceLayout>;
}

function XmlDeliveryForm({ companyId, canOpenCompany, onAccessError, onNotice }: {
  companyId: string; canOpenCompany: boolean; onAccessError: (error?: unknown) => void; onNotice: (notice: ActionNotice) => void;
}) {
  const queryClient = useQueryClient();
  const [period, setPeriod] = useState(previousMonth);
  /** Chave fixa por confirmação: Enter ou clique repetido reenviam a mesma solicitação. */
  const [confirmKey, setConfirmKey] = useState<string | null>(null);
  const [historyOpen, setHistoryOpen] = useState(false);
  const summary = useQuery({
    queryKey: ['xml-export-summary', companyId, period.year, period.month],
    queryFn: () => api.xmlExportSummary(companyId, period.year, period.month),
    placeholderData: keepPreviousData,
  });
  useEffect(() => { if (isAccessError(summary.error)) onAccessError(summary.error); }, [summary.error, onAccessError]);
  // Linha informativa: enquanto carrega ou se falhar, não aparece e não bloqueia o envio manual (Spec Configurações D7).
  const companySettings = useQuery({ queryKey: ['company-settings', companyId], queryFn: () => api.companySettings(companyId) });
  const autoSend = companySettings.data?.settings.accountantXmlAutoSend;

  const today = new Date();
  const [currentYear, currentMonth] = (summary.data?.currentPeriod ?? `${today.getFullYear()}-${pad(today.getMonth() + 1)}`).split('-').map(Number);
  const firstYear = Math.min(summary.data?.firstYear ?? currentYear, period.year, currentYear);
  const years = Array.from({ length: currentYear - firstYear + 1 }, (_, index) => currentYear - index);
  const isFuture = (year: number, month: number) => year > currentYear || (year === currentYear && month > currentMonth);
  const data = summary.isSuccess && !summary.isPlaceholderData ? summary.data : null;
  const count = data?.documentCount ?? 0;
  const periodText = label(period.year, period.month);

  const download = useMutation({
    mutationFn: (input: { year: number; month: number; fileName: string }) => api.xmlExport(companyId, input.year, input.month).then(blob => ({ blob, fileName: input.fileName })),
    onSuccess: ({ blob, fileName }) => {
      const url = URL.createObjectURL(blob), anchor = document.createElement('a');
      anchor.href = url; anchor.download = fileName; document.body.appendChild(anchor); anchor.click(); anchor.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    },
    onError: error => { if (isAccessError(error)) onAccessError(error); },
  });
  const send = useMutation({
    mutationFn: (input: { year: number; month: number; key: string }) => api.sendXmlToAccountant(companyId, input.year, input.month, input.key),
    // O diálogo fecha sozinho (closeOnSuccess), com a animação de saída; onClose limpa a chave.
    onSuccess: async () => {
      onNotice({ id: Date.now(), title: 'Envio de XML', message: 'Envio para o contador colocado na fila.', tone: 'success', duration: 5000 });
      await queryClient.invalidateQueries({ queryKey: ['xml-deliveries', companyId] });
    },
    onError: error => { if (isAccessError(error)) onAccessError(error); },
  });

  // O ajuste do mês acontece no handler, não num Effect: a lista de meses futuros é derivada do mês corrente do servidor.
  function changeYear(year: number) { setPeriod(current => ({ year, month: isFuture(year, current.month) ? currentMonth : current.month })); download.reset(); }
  function changeMonth(month: number) { setPeriod(current => ({ ...current, month })); download.reset(); }

  return <>
    <section className="fiscal-card xml-delivery" aria-labelledby="xml-delivery-heading">
      <div className="xml-delivery__head">
        <div>
          <h2 id="xml-delivery-heading">XMLs das notas de produção</h2>
          <p>Entram as NFS-e de produção autorizadas no mês escolhido, pelo horário da empresa.</p>
          {autoSend !== undefined && <p className="xml-delivery__auto" role="status">
            {autoSend ? 'Envio automático ligado: os XMLs do mês anterior são enviados entre os dias 1 e 5.' : 'Envio automático desligado.'} <Link to="/config">Ajustar em Configurações</Link>
          </p>}
        </div>
        <button type="button" className="button button--secondary" onClick={() => setHistoryOpen(true)}><History size={16} aria-hidden="true" /> Histórico</button>
      </div>
      <div className="xml-delivery__body">
        <fieldset className="xml-delivery__period">
          <legend>Período</legend>
          <label className="field"><span>Ano</span><select value={period.year} onChange={event => changeYear(Number(event.target.value))}>
            {years.map(year => <option key={year} value={year}>{year}</option>)}
          </select></label>
          <label className="field"><span>Mês</span><select value={period.month} onChange={event => changeMonth(Number(event.target.value))}>
            {MONTHS.map((name, index) => <option key={name} value={index + 1} disabled={isFuture(period.year, index + 1)}>{name}</option>)}
          </select></label>
        </fieldset>
        <dl className="xml-delivery__summary" aria-live="polite">
          <div className="xml-delivery__row">
            <dt>XMLs de {periodText}</dt>
            {!data ? <dd className="xml-delivery__value xml-delivery__value--muted">{summary.isError ? 'Consulta indisponível.' : 'Consultando...'}</dd>
              : count > 0 ? <dd className="xml-delivery__value"><strong>{count}</strong> {notes(count)}</dd>
                : <dd className="xml-delivery__value xml-delivery__value--muted">Não há XMLs autorizados no período {periodText}.</dd>}
          </div>
          <div className="xml-delivery__row">
            <dt>Destinatário</dt>
            {!data ? <dd className="xml-delivery__value xml-delivery__value--muted">Consultando...</dd>
              : data.accountingEmail.configured ? <dd className="xml-delivery__value xml-delivery__email">{data.accountingEmail.masked}</dd>
                : <>
                  <dd className="xml-delivery__value xml-delivery__value--warning">E-mail da contabilidade não cadastrado</dd>
                  <dd className="xml-delivery__row-action">{canOpenCompany
                    ? <Link className="button button--secondary" to="/empresa">Cadastrar e-mail</Link>
                    : <span>Peça a quem administra a empresa para cadastrar.</span>}</dd>
                </>}
          </div>
        </dl>
      </div>
      {summary.isError && !isAccessError(summary.error) && <p className="fiscal-alert fiscal-alert--error xml-delivery__alert" role="alert"><AlertCircle size={17} />{errorText(summary.error, 'Não foi possível consultar as notas.')} <button type="button" onClick={() => summary.refetch()}>Tentar novamente</button></p>}
      {download.isError && !isAccessError(download.error) && <p className="fiscal-alert fiscal-alert--error xml-delivery__alert" role="alert"><AlertCircle size={17} />{errorText(download.error, 'Não foi possível gerar o arquivo.')}</p>}
      <div className="xml-delivery__actions">
        <button type="button" className="button button--secondary" disabled={!data || count === 0 || download.isPending}
          onClick={() => data && download.mutate({ ...period, fileName: data.fileName })}><Download size={16} aria-hidden="true" /> {download.isPending ? 'Gerando arquivo...' : 'Baixar pasta com XMLs'}</button>
        <button type="button" className="button button--primary" disabled={!data || count === 0 || !data.accountingEmail.configured || send.isPending}
          onClick={() => { send.reset(); setConfirmKey(crypto.randomUUID()); }}><Send size={16} aria-hidden="true" /> Enviar para o Contador</button>
      </div>
    </section>
    {confirmKey && data && <RegistrationDialog eyebrow="ENVIO DE XML" title="Enviar para o contador?" panelClassName="xml-dialog xml-dialog--confirm"
      initialFocus=".xml-dialog__confirm" dismissDisabled={send.isPending} closeOnSuccess={send.isSuccess} onClose={() => setConfirmKey(null)}>
      {requestClose => <div className="xml-dialog__body">
        <p>Os XMLs de <strong>{count}</strong> {notes(count)} de {periodText} serão enviados para <strong>{data.accountingEmail.masked}</strong>.</p>
        {send.isError && !isAccessError(send.error) && <p className="fiscal-alert fiscal-alert--error" role="alert"><AlertCircle size={17} />{errorText(send.error, 'Não foi possível enviar.')}</p>}
        <div className="xml-dialog__actions">
          <button type="button" className="button button--secondary" onClick={requestClose} disabled={send.isPending}>Cancelar</button>
          <button type="button" className="button button--primary xml-dialog__confirm" disabled={send.isPending}
            onClick={() => send.mutate({ ...period, key: confirmKey })}>{send.isPending ? 'Enviando...' : 'Enviar'}</button>
        </div>
      </div>}
    </RegistrationDialog>}
    {historyOpen && <XmlDeliveryHistoryDialog companyId={companyId} onClose={() => setHistoryOpen(false)} />}
  </>;
}
