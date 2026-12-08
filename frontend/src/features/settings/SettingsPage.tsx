import { useEffect, useState } from 'react';
import { Link } from 'react-router';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertCircle, LoaderCircle } from 'lucide-react';
import { canOpenScreen, PERMISSION_DENIED_MESSAGE } from '@gestaonf/permissions';
import { api, ApiError, type CompanySettingsValues, type User } from '../../api/client';
import { ActionToast, type ActionNotice } from '../../components/ActionToast';
import { CompanyFilter } from '../../components/CompanyFilter';
import { useCompanyFilter } from '../../components/company-filter';
import { WorkspaceLayout } from '../../components/WorkspaceLayout';
import { permissionView } from '../permissions/usePermissions';
import '../../components/switch.css';
import './settings.css';

type SettingKey = keyof CompanySettingsValues;

/** Textos da Spec Configurações §11.1. */
const SETTINGS: Array<{ key: SettingKey; card: string; label: string; description: string }> = [
  { key: 'cancelSaleOnNfseCancel', card: 'Vendas e notas fiscais', label: 'Cancelar nota cancela venda',
    description: 'Quando a SEFIN confirmar o cancelamento da última NFS-e ativa de um pedido, o pedido é cancelado e os recebimentos dele são estornados com o motivo "NFS-e (número) cancelada". Vale para homologação e produção.' },
  { key: 'accountantXmlAutoSend', card: 'Fiscal', label: 'Envio automático de XML ao contador',
    description: 'Todo mês, entre os dias 1 e 5, a partir das 6h, os XMLs das NFS-e de produção autorizadas no mês anterior são enviados ao e-mail da contabilidade. Mês sem notas não gera envio.' },
  { key: 'crmStatusAutomation', card: 'CRM', label: 'Automação dos status do CRM',
    description: 'Agendar uma reunião leva a negociação Novo lead, Em contato, Perdido ou Desqualificado para Qualificado. Confirmar o pedido de uma proposta leva a negociação para Ganho. Se esse pedido for cancelado, a negociação volta para Qualificado quando o ganho foi automático.' },
];

/** Tela /config: automações por empresa. Qualquer membro abre; cada opção exige a sua permissão (D14). */
export function SettingsPage({ user }: { user: User }) {
  const queryClient = useQueryClient();
  const companies = useQuery({ queryKey: ['companies'], queryFn: api.companies });
  const companyFilter = useCompanyFilter(user.id, 'settings', companies.data, 'single');
  const companyId = companyFilter.scope.kind === 'single' ? companyFilter.scope.companyId : '';
  const canOpenCompany = !!companyId && canOpenScreen(permissionView(companies.data, companyId).viewer, 'company');
  const [notice, setNotice] = useState<ActionNotice | null>(null);
  const logout = useMutation({ mutationFn: api.logout, onSuccess: () => { queryClient.clear(); window.location.assign('/Clientes'); } });
  // Mesmo padrão da XmlDeliveryPage: o aviso sai sozinho depois da duração.
  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(null), notice.duration ?? 5000);
    return () => window.clearTimeout(timer);
  }, [notice]);

  return <WorkspaceLayout user={user} companies={companies.data} operationCompanyId={companyId} supportCompanyId={companyId || undefined}
    onLogout={() => logout.mutate()} loggingOut={logout.isPending} className="settings-workspace">
    <main id="workspace-main" className="settings-page" tabIndex={-1}>
      <header className="settings-page__header">
        <div>
          <h1 className="settings-page__title">Configurações</h1>
          <p className="settings-page__lead">Automações da empresa. Cada opção vale só para a empresa selecionada.</p>
        </div>
        <div className="settings-page__company"><CompanyFilter mode="single" companies={companies.data ?? []} value={companyFilter.filterSelection} onChange={companyFilter.setSelection} disabled={!companies.data?.length} /></div>
      </header>
      {companyFilter.announcement && <p role="status">{companyFilter.announcement}</p>}
      {companies.isError && <p className="settings-alert" role="alert"><AlertCircle size={17} aria-hidden="true" />Não foi possível carregar as empresas. <button type="button" onClick={() => companies.refetch()}>Tentar novamente</button></p>}
      {companyFilter.revalidationBlocked && <p className="settings-alert" role="alert"><AlertCircle size={17} aria-hidden="true" />Não foi possível validar o acesso das empresas. <button type="button" onClick={companyFilter.retryScope}>Tentar novamente</button></p>}
      {companyId && <SettingsForm key={companyId} companyId={companyId} canOpenCompany={canOpenCompany} onNotice={setNotice} />}
    </main>
    <ActionToast notice={notice} />
  </WorkspaceLayout>;
}

/** Uma mutação para os três switches; sem atualização otimista: o switch muda quando a resposta chega. */
function SettingsForm({ companyId, canOpenCompany, onNotice }: { companyId: string; canOpenCompany: boolean; onNotice: (notice: ActionNotice) => void }) {
  const queryClient = useQueryClient();
  const queryKey = ['company-settings', companyId];
  const settings = useQuery({ queryKey, queryFn: () => api.companySettings(companyId) });
  const [error, setError] = useState('');
  const save = useMutation({
    // A versão esperada vem do valor exibido no clique, sem asserção de não nulo.
    mutationFn: (input: { expectedVersion: number } & Partial<CompanySettingsValues>) => api.updateCompanySettings(companyId, input),
    onMutate: () => setError(''),
    onSuccess: data => { queryClient.setQueryData(queryKey, data); onNotice({ id: Date.now(), title: 'Configuração salva.', tone: 'success', duration: 4000 }); },
    onError: cause => {
      if (cause instanceof ApiError && cause.code === 'COMPANY_SETTINGS_CHANGED') {
        void queryClient.invalidateQueries({ queryKey });
        setError('As configurações foram alteradas por outra pessoa. Os valores atuais foram carregados.');
        return;
      }
      setError('Não foi possível salvar a configuração. Tente novamente.');
    },
  });

  if (settings.isPending) return <p className="settings-status" role="status">Carregando configurações...</p>;
  if (settings.isError) return <p className="settings-alert" role="alert"><AlertCircle size={17} aria-hidden="true" />Não foi possível carregar as configurações. <button type="button" onClick={() => settings.refetch()}>Tentar novamente</button></p>;
  const data = settings.data;
  return <div className="settings-cards">
    {error && <p className="settings-alert" role="alert"><AlertCircle size={17} aria-hidden="true" />{error}</p>}
    {SETTINGS.map(item => <section key={item.key} className="settings-card" aria-labelledby={`settings-${item.key}-card`}>
      <h2 id={`settings-${item.key}-card`}>{item.card}</h2>
      <SettingSwitch id={`settings-${item.key}`} label={item.label} description={item.description} checked={data.settings[item.key]} canEdit={data.canEdit[item.key]}
        busy={save.isPending || settings.isFetching} saving={save.isPending && save.variables?.[item.key] !== undefined} onChange={value => save.mutate({ expectedVersion: data.version, [item.key]: value })} />
      {item.key === 'accountantXmlAutoSend' && !data.context.accountingEmailConfigured && <p className="settings-card__hint">
        Cadastre o e-mail da contabilidade em Empresa para o envio automático acontecer.{canOpenCompany && <> <Link to="/empresa">Abrir Empresa</Link></>}
      </p>}
    </section>)}
  </div>;
}

function SettingSwitch({ id, label, description, checked, canEdit, busy, saving, onChange }: {
  id: string; label: string; description: string; checked: boolean; canEdit: boolean; busy: boolean; saving: boolean; onChange: (value: boolean) => void;
}) {
  const describedBy = canEdit ? `${id}-description` : `${id}-description ${id}-denied`;
  return <div className="setting-switch">
    <label className="setting-switch__label">
      <input type="checkbox" role="switch" className="switch" checked={checked} disabled={!canEdit || busy} aria-describedby={describedBy} aria-busy={saving || undefined} onChange={event => onChange(event.target.checked)} />
      <span>{label}</span>
      {saving && <LoaderCircle size={14} className="is-spinning" aria-hidden="true" />}
    </label>
    <p id={`${id}-description`} className="setting-switch__description">{description}</p>
    {!canEdit && <p id={`${id}-denied`} className="setting-switch__denied">{PERMISSION_DENIED_MESSAGE}</p>}
  </div>;
}
