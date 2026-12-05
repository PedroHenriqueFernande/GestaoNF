import { useEffect, useRef, useState, type FormEvent } from 'react';
import { useMutation } from '@tanstack/react-query';
import { api, ApiError } from '../../api/client';

/** Confirmação de "Descartar rascunho" (D03): apaga de vez. 404 = já descartado em outro lugar, tratado como sucesso. */
export function SaleDiscardDialog({ companyId, sale, onClose, onDiscarded }: {
  companyId: string; sale: { id: string; orderCode: string; version: number }; onClose: () => void; onDiscarded: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const [error, setError] = useState('');
  /** Trava síncrona contra duplo clique (o `isPending` só atualiza no tick seguinte). */
  const sending = useRef(false);
  useEffect(() => { ref.current?.showModal(); }, []);
  const discard = useMutation({
    mutationFn: () => api.discardSale(companyId, sale.id, sale.version),
    onSuccess: () => { ref.current?.close(); onDiscarded(); },
    onError: (cause) => {
      if (cause instanceof ApiError && cause.status === 404) { ref.current?.close(); onDiscarded(); return; }
      setError(cause instanceof Error ? cause.message : 'Não foi possível descartar o rascunho.');
    },
    onSettled: () => { sending.current = false; },
  });
  const cancel = () => { if (sending.current) return; ref.current?.close(); onClose(); };
  const submit = (event: FormEvent) => { event.preventDefault(); if (sending.current) return; sending.current = true; discard.mutate(); };
  return <dialog ref={ref} className="sale-delete-dialog" aria-labelledby="sale-discard-title" aria-describedby="sale-discard-text" onCancel={(event) => { event.preventDefault(); cancel(); }}>
    <form onSubmit={submit}>
      <h2 id="sale-discard-title">Descartar rascunho #{sale.orderCode}</h2>
      <p id="sale-discard-text">O rascunho e os anexos serão apagados.</p>
      {error && <p className="inline-error" role="alert">{error}</p>}
      <footer><button type="button" className="button button--secondary" data-workspace-close onClick={cancel}>Voltar</button>
        <button type="submit" className="button button--danger" disabled={discard.isPending}>{discard.isPending ? 'Descartando...' : 'Descartar rascunho'}</button></footer>
    </form>
  </dialog>;
}
