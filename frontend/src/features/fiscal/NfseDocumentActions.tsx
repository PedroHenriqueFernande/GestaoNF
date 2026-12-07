import { useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Ban, Download, LoaderCircle, RefreshCw, Replace, Undo2 } from 'lucide-react';
import { api } from '../../api/client';
import type { NfsePermissions } from './NfseSaleActions';
import type { NfseDocument, NfseSaleState } from '../../api/nfse.types';
import { NfseActionForm, type NfseActionKind } from './NfseActionForm';

const CANCELLATION_IN_PROGRESS = ['PENDING', 'READY', 'SENDING', 'UNKNOWN'];

export const documentStatusName = (document: NfseDocument) => document.status === 'CANCELLED' ? 'Cancelada' : document.status === 'SUBSTITUTED' ? 'Substituída'
  : document.cancellation && CANCELLATION_IN_PROGRESS.includes(document.cancellation.status) ? 'Cancelamento em andamento' : document.substitution ? 'Substituição aberta' : 'Autorizada';

export function NfseDocumentActions({ companyId, saleId, document, state, nfse, onXml, onError }: {
  companyId: string; saleId: string; document: NfseDocument; state: NfseSaleState | undefined; nfse: NfsePermissions;
  onXml: (id: string, number: string) => void; onError: (message: string) => void;
}) {
  const queryClient = useQueryClient();
  const [panel, setPanel] = useState<NfseActionKind | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const refresh = () => { for (const name of ['nfse-emissions', 'nfse-state', 'sale']) void queryClient.invalidateQueries({ queryKey: [name, companyId, saleId] }); };
  const fail = (cause: unknown, fallback: string) => onError(cause instanceof Error ? cause.message : fallback);

  const discard = useMutation({ mutationFn: () => api.discardNfseSubstitution(companyId, document.id),
    onSuccess: () => { onError(''); refresh(); }, onError: cause => fail(cause, 'Não foi possível desistir da substituição.') });
  const reconcile = useMutation({ mutationFn: (eventId: string) => api.reconcileNfseCancellation(companyId, eventId),
    onSuccess: () => { onError(''); refresh(); }, onError: cause => fail(cause, 'Não foi possível consultar o cancelamento.') });

  const active = state?.activeDocuments.find(item => item.id === document.id);
  const cancelling = !!document.cancellation && CANCELLATION_IN_PROGRESS.includes(document.cancellation.status);
  const busy = submitting || discard.isPending || reconcile.isPending;
  const toggle = (kind: NfseActionKind) => setPanel(panel === kind ? null : kind);
  const failed = document.cancellation?.status === 'REJECTED' ? document.cancellation : null;

  return <div className="nfse-document">
    <div className="nfse-document__head"><p>NFS-e nº {document.number}</p><span className={`nfse-chip nfse-chip--${document.status === 'AUTHORIZED' && !cancelling ? (document.substitution ? 'warning' : 'ok') : cancelling ? 'warning' : 'muted'}`}>{documentStatusName(document)}</span></div>
    <small>Chave: {document.accessKey}</small>
    {document.status === 'CANCELLED' && document.cancellation && <small>Motivo do cancelamento: {document.cancellation.reasonText}</small>}
    {failed && <p className="nfse-emission__error">Cancelamento recusado pelo ambiente nacional. A nota continua válida.{failed.lastError ? `\n${failed.lastError}` : ''}</p>}
    {document.substitution && <p className="nfse-document__note">Substituição aberta: corrija a venda e use “Emitir substituta”.</p>}
    <div className="nfse-document__actions">
      <button className="button button--secondary" type="button" onClick={() => onXml(document.id, document.number)}><Download size={14} /> Baixar XML autorizado</button>
      {document.status === 'AUTHORIZED' && !cancelling && <>
        {nfse.cancel && active?.canCancel && <button className="button button--secondary" type="button" disabled={busy} onClick={() => toggle('cancel')}><Ban size={14} /> Cancelar NFS-e</button>}
        {nfse.correct && active?.canSubstitute && <button className="button button--secondary" type="button" disabled={busy} onClick={() => toggle('substitute')}><Replace size={14} /> Substituir NFS-e</button>}
        {nfse.correct && document.substitution && <button className="button button--secondary" type="button" disabled={busy} onClick={() => discard.mutate()}>{discard.isPending ? <LoaderCircle size={14} className="is-spinning" /> : <Undo2 size={14} />} Desistir da substituição</button>}
      </>}
      {nfse.cancel && cancelling && document.cancellation?.status === 'UNKNOWN' && <button className="button button--secondary" type="button" disabled={busy} onClick={() => reconcile.mutate(document.cancellation!.id)}><RefreshCw size={14} /> Consultar resultado do cancelamento</button>}
    </div>
    {panel && <NfseActionForm key={panel} companyId={companyId} saleId={saleId} documentId={document.id} kind={panel}
      onDone={() => setPanel(null)} onBack={() => setPanel(null)} onError={onError} onPendingChange={setSubmitting} />}
  </div>;
}
