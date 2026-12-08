import { useEffect, useRef, useState, type FormEvent } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Ban, LoaderCircle, Replace, X } from 'lucide-react';
import { NFSE_CANCEL_SALE_PERMISSION_MESSAGE } from '@gestaonf/permissions';
import { api, ApiError } from '../../api/client';
import type { NfseCancelInput, NfseSubstitutionInput } from '../../api/nfse.types';
import { permissionView } from '../permissions/usePermissions';
import { NFSE_REJECTIONS_KEY } from './nfse-helpers';
import './nfse.css';

const CANCEL_REASONS: Array<[NfseCancelInput['reasonCode'], string]> = [['1', 'Erro na emissão'], ['2', 'Serviço não prestado'], ['9', 'Outros']];
const SUBSTITUTION_REASONS: Array<[NfseSubstitutionInput['reasonCode'], string]> = [
  ['99', 'Correção de dados da nota (outros)'], ['01', 'Desenquadramento do Simples Nacional'], ['02', 'Enquadramento no Simples Nacional'],
  ['03', 'Inclusão retroativa de imunidade ou isenção'], ['04', 'Exclusão retroativa de imunidade ou isenção'], ['05', 'Rejeição pelo tomador ou intermediário'],
];
const MIN = 15, MAX = 255;

export type NfseActionKind = 'cancel' | 'substitute';

/** Motivo e justificativa do cancelamento ou da abertura de substituição de uma NFS-e autorizada. */
export function NfseActionForm({ companyId, saleId, documentId, kind, onDone, onBack, onError, onPendingChange }: {
  companyId: string; saleId: string; documentId: string; kind: NfseActionKind;
  onDone: () => void; onBack: () => void; onError: (message: string) => void; onPendingChange?: (pending: boolean) => void;
}) {
  const queryClient = useQueryClient();
  const [cancelCode, setCancelCode] = useState<NfseCancelInput['reasonCode']>('1');
  const [substituteCode, setSubstituteCode] = useState<NfseSubstitutionInput['reasonCode']>('99');
  const [text, setText] = useState('');
  const key = useRef<string | null>(null);
  const refresh = () => { for (const name of ['nfse-emissions', 'nfse-state', 'sale']) void queryClient.invalidateQueries({ queryKey: [name, companyId, saleId] }); void queryClient.invalidateQueries({ queryKey: NFSE_REJECTIONS_KEY }); };
  const fail = (cause: unknown, fallback: string) => onError(cause instanceof Error ? cause.message : fallback);
  const succeed = () => { key.current = null; onError(''); refresh(); onDone(); };

  const isCancel = kind === 'cancel';
  const companies = useQuery({ queryKey: ['companies'], queryFn: api.companies, enabled: isCancel });
  const settings = useQuery({ queryKey: ['company-settings', companyId], queryFn: () => api.companySettings(companyId), enabled: isCancel, refetchOnMount: 'always' });
  // Mesma chave de SaleActionsMenu e NfseRowAction; refeita ao abrir para o aviso refletir as notas ativas de agora.
  const fiscal = useQuery({ queryKey: ['nfse-state', companyId, saleId], queryFn: () => api.nfseState(companyId, saleId), enabled: isCancel, refetchOnMount: 'always' });
  const cancelSale = settings.data?.settings.cancelSaleOnNfseCancel === true;
  const access = permissionView(companies.data, companyId);
  const canCancelWithSale = access.can('sales.delete') && access.can('finance.reverse');
  // Generaliza o critério da Spec (uma nota ativa e é esta): também cobre a lista que já não traz esta nota.
  const isLastActive = fiscal.data?.activeDocuments.every(document => document.id === documentId) ?? false;
  const cancelLoading = isCancel && (settings.isPending || companies.isPending || !fiscal.isFetchedAfterMount);
  const cancelLoadError = isCancel && !cancelLoading && (settings.isError || fiscal.isError || companies.isError);
  const saleDenied = isCancel && !cancelLoading && !cancelLoadError && cancelSale && !canCancelWithSale;
  const reloadCancelContext = () => { void settings.refetch(); void fiscal.refetch(); void companies.refetch(); };
  const deniedId = `nfse-denied-${documentId}`;

  // A chave de idempotência vale para a mesma tentativa: repetir o envio após falha não abre um segundo cancelamento.
  const cancel = useMutation({ mutationFn: () => { key.current ??= crypto.randomUUID(); return api.cancelNfse(companyId, documentId, key.current, { reasonCode: cancelCode, reasonText: text.trim(), cancelSale }); },
    onSuccess: succeed,
    onError: cause => {
      // Nada foi gravado nesses dois casos: a próxima tentativa usa chave nova, com o retrato atualizado.
      if (cause instanceof ApiError && cause.code === 'SALE_CANCEL_SETTING_CHANGED') { key.current = null; void settings.refetch(); void fiscal.refetch(); }
      if (cause instanceof ApiError && cause.code === 'NFSE_CANCEL_SALE_PERMISSION_REQUIRED') { key.current = null; void queryClient.invalidateQueries({ queryKey: ['companies'] }); }
      fail(cause, 'Não foi possível solicitar o cancelamento.');
    } });
  const substitute = useMutation({ mutationFn: () => api.openNfseSubstitution(companyId, documentId, { reasonCode: substituteCode, ...(text.trim() ? { reasonText: text.trim() } : {}) }),
    onSuccess: succeed, onError: cause => fail(cause, 'Não foi possível abrir a substituição.') });

  const busy = cancel.isPending || substitute.isPending;
  const pendingChange = useRef(onPendingChange); pendingChange.current = onPendingChange;
  useEffect(() => { pendingChange.current?.(busy); }, [busy]);
  const length = text.trim().length;
  const textValid = kind === 'cancel' || substituteCode === '99' ? length >= MIN && length <= MAX : length === 0 || (length >= MIN && length <= MAX);
  const submit = (event: FormEvent) => { event.preventDefault(); if (kind === 'cancel') cancel.mutate(); else substitute.mutate(); };
  const countId = `nfse-count-${documentId}`;

  return <form className="nfse-action-form" onSubmit={submit}>
    {kind === 'cancel' ? <>
      <p>O cancelamento é enviado ao ambiente nacional e <strong>não pode ser desfeito</strong>.</p>
      {cancelLoading ? <p role="status">Carregando...</p>
        : cancelLoadError ? <p className="nfse-alert" role="alert">Não foi possível carregar as configurações da empresa. <button type="button" onClick={reloadCancelContext}>Tentar novamente</button></p>
        : !cancelSale ? <p>A venda e o financeiro não são alterados.</p>
        : <p>{isLastActive
          ? 'Com a opção "Cancelar nota cancela venda" ligada, quando a SEFIN confirmar o cancelamento, a venda será cancelada e os recebimentos dela serão estornados.'
          : 'A venda continua ativa porque ainda há outra NFS-e autorizada para ela. Ela só será cancelada quando a última nota for cancelada.'}</p>}
      {saleDenied && <p id={deniedId} className="nfse-alert" role="alert">{NFSE_CANCEL_SALE_PERMISSION_MESSAGE}</p>}
      <label>Motivo<select value={cancelCode} onChange={event => setCancelCode(event.target.value as NfseCancelInput['reasonCode'])} disabled={busy}>{CANCEL_REASONS.map(([code, name]) => <option key={code} value={code}>{name}</option>)}</select></label>
    </> : <>
      <p>A venda ficará editável. Corrija o que for preciso e emita a nota substituta; a nota atual só é substituída quando a nova for autorizada.</p>
      <p><strong>Para MEI e ME/EPP, a competência, o tomador e o valor do serviço não podem mudar</strong> na substituição. Se o erro estiver em um deles, cancele a nota e emita outra.</p>
      <label>Motivo<select value={substituteCode} onChange={event => setSubstituteCode(event.target.value as NfseSubstitutionInput['reasonCode'])} disabled={busy}>{SUBSTITUTION_REASONS.map(([code, name]) => <option key={code} value={code}>{name}</option>)}</select></label>
    </>}
    <label>Justificativa{kind === 'substitute' && substituteCode !== '99' ? ' (opcional)' : ''}<textarea value={text} maxLength={MAX} rows={3} onChange={event => setText(event.target.value)} disabled={busy} aria-describedby={countId} /></label>
    <small id={countId} className={textValid ? '' : 'is-invalid'}>{length}/{MAX} caracteres{!textValid ? ` · mínimo de ${MIN}` : ''}</small>
    <div><button type="button" className="button button--secondary" data-workspace-close onClick={onBack} disabled={busy}>Voltar</button>
      <button type="submit" className={`button ${kind === 'cancel' ? 'button--danger' : 'button--primary'}`} disabled={!textValid || busy || (isCancel && (cancelLoading || cancelLoadError || saleDenied || settings.isFetching || fiscal.isFetching))} aria-describedby={saleDenied ? deniedId : undefined}>{busy ? <LoaderCircle size={14} className="is-spinning" /> : kind === 'cancel' ? <Ban size={14} /> : <Replace size={14} />} {kind === 'cancel' ? 'Confirmar cancelamento' : 'Abrir substituição'}</button></div>
  </form>;
}

/** Cancelar ou substituir uma NFS-e a partir do menu ⋯ da venda, sem abrir o histórico de emissões. */
export function NfseActionDialog({ companyId, saleId, document, kind, onClose }: {
  companyId: string; saleId: string; document: { id: string; number: string }; kind: NfseActionKind; onClose: () => void;
}) {
  const panel = useRef<HTMLDivElement>(null);
  const [error, setError] = useState('');
  const busy = useRef(false);
  const close = useRef(onClose); close.current = onClose;
  useEffect(() => {
    const old = window.document.body.style.overflow;
    const focus = window.document.activeElement as HTMLElement | null;
    window.document.body.style.overflow = 'hidden';
    panel.current?.focus();
    // Captura: o painel da venda por trás também ouve Esc e Tab e não pode recebê-los enquanto este diálogo estiver aberto.
    const keyboard = (event: KeyboardEvent) => {
      if (event.key === 'Escape') { event.stopImmediatePropagation(); if (!busy.current) close.current(); }
      if (event.key !== 'Tab') return;
      event.stopImmediatePropagation();
      const items = Array.from(panel.current?.querySelectorAll<HTMLElement>('button:not([disabled]), select:not([disabled]), textarea:not([disabled])') ?? []).filter(e => e.getClientRects().length);
      const first = items[0], last = items.at(-1);
      if (!first || !last) return;
      if (event.shiftKey && (window.document.activeElement === first || window.document.activeElement === panel.current)) { event.preventDefault(); last.focus(); }
      else if (!event.shiftKey && (window.document.activeElement === last || window.document.activeElement === panel.current)) { event.preventDefault(); first.focus(); }
    };
    window.document.addEventListener('keydown', keyboard, true);
    return () => { window.document.body.style.overflow = old; window.document.removeEventListener('keydown', keyboard, true); focus?.focus(); };
  }, []);

  const title = `${kind === 'cancel' ? 'Cancelar' : 'Substituir'} NFS-e nº ${document.number}`;
  return <div className="nfse-backdrop" data-nfse-dialog onMouseDown={event => { if (event.target === event.currentTarget && !busy.current) onClose(); }}>
    <div className="nfse-dialog nfse-dialog--compact" ref={panel} role="dialog" aria-modal="true" aria-labelledby="nfse-action-title" tabIndex={-1}>
      <header><div><span>FISCAL / NOTA DE SERVIÇO</span><h2 id="nfse-action-title">{title}</h2></div><button type="button" data-workspace-close onClick={() => { if (!busy.current) onClose(); }} aria-label="Fechar"><X size={21} /></button></header>
      <div className="nfse-dialog__body">
        {error && <p role="alert" className="nfse-alert">{error}</p>}
        <NfseActionForm companyId={companyId} saleId={saleId} documentId={document.id} kind={kind} onDone={onClose} onBack={onClose} onError={setError} onPendingChange={pending => { busy.current = pending; }} />
      </div>
    </div>
  </div>;
}
