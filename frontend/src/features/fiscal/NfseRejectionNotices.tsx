import { useEffect, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, ApiError } from '../../api/client';
import type { NfseRejectionNotice } from '../../api/nfse.types';
import { NFSE_REJECTIONS_KEY } from './nfse-helpers';
import './nfse.css';

/** Com pedido do usuário em andamento, a recusa chega em até 10 s; fora disso, a consulta lenta cobre pedidos feitos fora desta aba (Nero, outro aparelho). */
const WATCH_POLL_MS = 10_000;
const IDLE_POLL_MS = 5 * 60_000;
const authFailure = (error: unknown) => error instanceof ApiError && (error.status === 401 || error.status === 403);
const noticeKey = (notice: NfseRejectionNotice) => `${notice.kind}:${notice.id}`;

/** D15: recusas de emissão e de cancelamento pedidas pelo usuário, em modal, em qualquer rota, uma por vez, até ele fechar. */
export function NfseRejectionNotices({ userId }: { userId: string }) {
  const queryClient = useQueryClient();
  /** Fechadas nesta aba: somem na hora; a confirmação no servidor é idempotente (várias abas). */
  const [closed, setClosed] = useState<ReadonlySet<string>>(() => new Set());
  const feed = useQuery({ queryKey: [...NFSE_REJECTIONS_KEY, userId], queryFn: api.nfseRejections,
    // Só 401/403 encerram o polling (sessão encerrada ou origem recusada; o fluxo de sessão existente assume).
    // Rede ou 5xx: mantém o ritmo (o último `data` segue valendo), para a recusa chegar quando a API voltar.
    refetchInterval: query => authFailure(query.state.error) ? false : query.state.data?.watch ? WATCH_POLL_MS : IDLE_POLL_MS,
    retry: (count, error) => !authFailure(error) && count < 2 });
  const acknowledge = useMutation({ mutationFn: (notice: NfseRejectionNotice) => api.acknowledgeNfseRejection(notice.kind, notice.id), retry: 2,
    onSettled: () => void queryClient.invalidateQueries({ queryKey: NFSE_REJECTIONS_KEY }) });
  const current = feed.data?.rejections.find(notice => !closed.has(noticeKey(notice)));
  if (!current) return null;
  const close = () => { setClosed(previous => new Set(previous).add(noticeKey(current))); acknowledge.mutate(current); };
  return <NfseRejectionDialog key={noticeKey(current)} notice={current} onClose={close} />;
}

function NfseRejectionDialog({ notice, onClose }: { notice: NfseRejectionNotice; onClose: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  // showModal: foco preso, resto inerte; close() no desmonte devolve o foco ao elemento anterior.
  useEffect(() => { const dialog = ref.current; if (dialog && !dialog.open) dialog.showModal(); return () => dialog?.close(); }, []);
  const cancellation = notice.kind === 'CANCELLATION';
  const title = cancellation ? `Cancelamento da NFS-e nº ${notice.documentNumber ?? ''} recusado` : `NFS-e do pedido #${notice.orderCode} não autorizada`;
  const [first, ...detail] = notice.message.split('\n');
  return <dialog ref={ref} className="nfse-rejection-dialog" aria-labelledby="nfse-rejection-title" aria-describedby="nfse-rejection-text"
    onCancel={event => { event.preventDefault(); onClose(); }}>
    <h2 id="nfse-rejection-title">{title}</h2>
    <div id="nfse-rejection-text">
      <p className="nfse-rejection-dialog__context">{notice.companyName} · pedido #{notice.orderCode}{cancellation ? ' · a nota continua válida' : ''}</p>
      <p className="nfse-rejection-dialog__reason"><strong>{first}</strong>{detail.map((line, index) => <span key={index}>{line}</span>)}</p>
    </div>
    <footer><button type="button" className="button button--primary" autoFocus onClick={onClose}>Entendi</button></footer>
  </dialog>;
}
