import { useEffect, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Eye, LoaderCircle, Lock, Send } from 'lucide-react';
import { api, type Sale } from '../../api/client';
import type { PermissionView } from '../permissions/usePermissions';
import { NFSE_REJECTIONS_KEY, nfsePermissions, oneLine, openNfseDocumentPdf, openNfsePreviewPdf } from './nfse-helpers';
import './nfse.css';

/** Andamento da própria venda (rápido) e trava por pendência em outra venda da empresa (D8; só nas linhas que oferecem emissão). */
const IN_PROGRESS_POLL_MS = 4000;
const COMPANY_LOCKED_POLL_MS = 10_000;

const message = (cause: unknown, fallback: string) => cause instanceof Error && cause.message ? cause.message : fallback;

/**
 * Botão de NFS-e da linha do Portal de Serviços: emite direto da lista ("Emitir substituta" quando há substituição aberta; "Nota travada, aguarde."
 * enquanto outra pendência fiscal trava a empresa) e, autorizada a nota, vira "Visualizar nota" (mesmo estilo), que abre o PDF
 * da nota numa nova guia. Baixar o XML, cancelar e substituir ficam no menu ⋯ da venda (SaleActionsMenu).
 * Abaixo do botão, todos veem "Não autorizada: …" ou "Cancelamento recusado: …" enquanto a recusa for o desfecho mais recente da venda (D15);
 * o modal para quem pediu é o NfseRejectionNotices, no shell.
 * A emissão não passa pela tela de prévia: o servidor exige o retrato fiscal que ela grava, então ele é gerado em
 * segundo plano e enviado na mesma ação. Pendências bloqueantes voltam como erro da emissão e aparecem no aviso.
 */
export function NfseRowAction({ sale, access, onNotice }: { sale: Sale; access: Pick<PermissionView, 'can'>; onNotice: (text: string) => void }) {
  const { companyId, id: saleId, orderCode } = sale;
  const queryClient = useQueryClient();
  const nfse = nfsePermissions(access);
  const [opening, setOpening] = useState<'preview' | 'note' | null>(null);
  /** Motivo da emissão recusada antes do envio (pendências da prévia ou falha da API), mostrado em modal até a pessoa fechar. */
  const [failure, setFailure] = useState<string | null>(null);
  /** Momento em que a emissão foi aceita; só um estado buscado depois dele diz o resultado. */
  const [sentAt, setSentAt] = useState<number | null>(null);
  const state = useQuery({ queryKey: ['nfse-state', companyId, saleId], queryFn: () => api.nfseState(companyId, saleId), enabled: sale.status === 'CONFIRMED', staleTime: 30_000,
    refetchInterval: query => { const data = query.state.data; return data?.inProgress ? IN_PROGRESS_POLL_MS : data?.companyLocked && data.emitMode ? COMPANY_LOCKED_POLL_MS : false; } });
  const refresh = () => { for (const key of ['nfse-state', 'nfse-emissions']) void queryClient.invalidateQueries({ queryKey: [key, companyId, saleId] }); void queryClient.invalidateQueries({ queryKey: ['fiscal-series', companyId] }); };

  const emit = useMutation({
    mutationFn: async () => {
      const preview = await api.previewNfse(companyId, saleId, { expectedSaleVersion: sale.version }, crypto.randomUUID());
      await api.emitNfse(companyId, saleId, preview.id, crypto.randomUUID());
    },
    onSuccess: () => { setSentAt(Date.now()); refresh(); void queryClient.invalidateQueries({ queryKey: NFSE_REJECTIONS_KEY }); },
    onError: cause => { setFailure(message(cause, 'Tente novamente.')); refresh(); },
  });

  // Cancelamento com efeito na venda (Spec Configurações D12): o fim do "em andamento" pode ter cancelado a venda e estornado recebimentos.
  const wasInProgress = useRef(false);
  useEffect(() => {
    const inProgress = state.data?.inProgress === true;
    if (wasInProgress.current && !inProgress) {
      void queryClient.invalidateQueries({ queryKey: ['sale', companyId, saleId] });
      void queryClient.invalidateQueries({ queryKey: ['sales'] });
    }
    wasInProgress.current = inProgress;
  }, [state.data?.inProgress, companyId, saleId, queryClient]);

  useEffect(() => {
    const data = state.data;
    if (sentAt === null || !data || state.dataUpdatedAt <= sentAt || data.inProgress) return;
    setSentAt(null);
    if (data.hasActiveDocuments && data.emitMode === null) { onNotice(`NFS-e do pedido #${orderCode} autorizada.`); return; }
    // Recusa: quem pediu vê o modal global (D15) e todos veem o texto na linha; aqui só antecipa a consulta dos avisos.
    void queryClient.invalidateQueries({ queryKey: NFSE_REJECTIONS_KEY });
  }, [sentAt, state.data, state.dataUpdatedAt, orderCode, onNotice, queryClient]);

  async function openPdf(kind: 'preview' | 'note') {
    setOpening(kind);
    try { await (kind === 'preview' ? openNfsePreviewPdf(companyId, saleId, sale.version) : openNfseDocumentPdf(companyId, saleId)); }
    catch (cause) { onNotice(`${kind === 'preview' ? 'Prévia da NFS-e' : 'PDF da NFS-e'} do pedido #${orderCode} não gerado: ${oneLine(message(cause, 'tente novamente.'))}`); }
    finally { setOpening(null); }
  }

  const failureDialog = failure && <NfseEmitFailureDialog saleId={saleId} orderCode={orderCode} message={failure} onClose={() => setFailure(null)} />;
  if (sale.status !== 'CONFIRMED' || !state.data) return failureDialog || null;
  const busy = emit.isPending || sentAt !== null || state.data.inProgress;
  const { emitMode, companyLocked } = state.data;
  /** Mesma regra de chave do servidor: emissão nova exige `issue`; a substituta, `correct` (D7). */
  const canEmit = emitMode === 'ISSUE' ? nfse.issue : emitMode === 'SUBSTITUTION' && nfse.correct;
  const substitute = emitMode === 'SUBSTITUTION';
  /** Prévia é opcional e só consulta: não reserva numeração nem condiciona a emissão. */
  const canPreview = (nfse.issue || nfse.correct) && state.data.emitMode === 'ISSUE' && !busy;
  const label = `NFS-e do pedido #${orderCode}`;
  const notice = state.data.fiscalNotice;
  /** D15: visível a todos até a próxima recusa, a aprovação ou o cancelamento registrado; não clicável. */
  const noticeText = notice ? `${notice.kind === 'EMISSION' ? 'Não autorizada' : 'Cancelamento recusado'}: ${oneLine(notice.message)}` : null;
  let button;
  /** Sem nota ativa o andamento é a emissão; com nota, é um cancelamento ou substituição em curso. */
  const busyText = emit.isPending || sentAt !== null || !state.data.hasActiveDocuments ? 'Emitindo' : 'Processando';
  if (busy) button = <button type="button" className="nfse-row-action is-busy" disabled aria-label={`${busyText} ${label}`}><LoaderCircle size={14} className="nfse-row-action__spin" aria-hidden="true" /> {busyText}…</button>;
  else if (canEmit && companyLocked) button = <button type="button" className="nfse-row-action is-locked" disabled aria-label={`Nota travada, aguarde. ${label}`}><Lock size={13} aria-hidden="true" /> Nota travada, aguarde.</button>;
  else if (canEmit) button = <button type="button" className="nfse-row-action nfse-row-action--emit" onClick={() => emit.mutate()} aria-label={substitute ? `Emitir substituta da ${label}` : `Emitir ${label}`}><Send size={13} aria-hidden="true" /> {substitute ? 'Emitir substituta' : 'Emitir NFS-e'}</button>;
  else if (state.data.hasActiveDocuments) button = <button type="button" className="nfse-row-action nfse-row-action--emit" onClick={() => void openPdf('note')} disabled={opening === 'note'} aria-label={`Visualizar ${label} (abre em nova guia)`}>{opening === 'note' ? <LoaderCircle size={13} className="nfse-row-action__spin" aria-hidden="true" /> : <Send size={13} aria-hidden="true" />} Visualizar nota</button>;
  else button = null;
  if (!button && !canPreview && !noticeText) return failureDialog || null;
  // stopPropagation: o clique no bloco não pode abrir a linha da tabela.
  return <div className="nfse-row-block" onClick={event => event.stopPropagation()}>
    {(button || canPreview) && <div className="nfse-row">
      {canPreview && <button type="button" className="nfse-row-action nfse-row-action--preview" onClick={() => void openPdf('preview')} disabled={opening === 'preview'} aria-label={`Prévia da ${label} (abre em nova guia)`}>{opening === 'preview' ? <LoaderCircle size={13} className="nfse-row-action__spin" aria-hidden="true" /> : <Eye size={13} aria-hidden="true" />} Prévia NFS-e</button>}
      {button}
    </div>}
    {noticeText && <p className="nfse-row-notice" title={noticeText}>{noticeText}</p>}
    {failureDialog}
  </div>;
}

/** Emissão barrada antes do envio: mesmo modal da recusa (NfseRejectionDialog). Uma pendência por linha; a primeira em destaque. */
function NfseEmitFailureDialog({ saleId, orderCode, message: text, onClose }: { saleId: string; orderCode: string; message: string; onClose: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  // showModal: foco preso, resto inerte; close() no desmonte devolve o foco ao botão de emitir.
  useEffect(() => { const dialog = ref.current; if (dialog && !dialog.open) dialog.showModal(); return () => dialog?.close(); }, []);
  const [first, ...detail] = text.split('\n').map(line => line.trim()).filter(Boolean);
  const id = `nfse-emit-failure-${saleId}`;
  // stopPropagation: o modal fica dentro da linha da tabela, e o clique nele não pode abrir a venda.
  return <dialog ref={ref} className="nfse-rejection-dialog" aria-labelledby={`${id}-title`} aria-describedby={`${id}-text`}
    onClick={event => event.stopPropagation()} onCancel={event => { event.preventDefault(); onClose(); }}>
    <h2 id={`${id}-title`}>NFS-e do pedido #{orderCode} não emitida</h2>
    <div id={`${id}-text`}>
      <p className="nfse-rejection-dialog__reason nfse-rejection-dialog__reason--plain"><strong>{first}</strong>{detail.map((line, index) => <span key={index}>{line}</span>)}</p>
    </div>
    <footer><button type="button" className="button button--primary" autoFocus onClick={onClose}>Entendi</button></footer>
  </dialog>;
}
