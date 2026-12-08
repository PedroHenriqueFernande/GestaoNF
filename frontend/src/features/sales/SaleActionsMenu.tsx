import { Fragment, useId, useLayoutEffect, useState, type CSSProperties } from 'react';
import { createPortal } from 'react-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { MoreHorizontal } from 'lucide-react';
import { useNavigate } from 'react-router';
import { api } from '../../api/client';
import { useDropdown } from '../../components/useDropdown';
import { NfseActionDialog, type NfseActionKind } from '../fiscal/NfseActionForm';
import { download, type NfsePermissions } from '../fiscal/nfse-helpers';
import { saleFinancePath, type SaleActions } from './sale-permissions';

/** NFS-e da venda no menu: só para venda confirmada. Erros (do XML) vão para `onNotice`. */
export type SaleMenuNfse = { saleId: string; confirmed: boolean; permissions: NfsePermissions; onNotice: (text: string) => void };

/** Menu ⋯ da venda (D15, APG Menu Button). Não renderiza nada sem ações permitidas. */
export function SaleActionsMenu({ orderCode, companyId, actions, nfse, onEdit, onDelete, onDiscard, className = '' }: {
  orderCode: string; companyId: string; actions: SaleActions; nfse?: SaleMenuNfse; onEdit: () => void;
  onDelete: (trigger: HTMLButtonElement | null) => void; onDiscard: (trigger: HTMLButtonElement | null) => void; className?: string;
}) {
  const navigate = useNavigate();
  const [nfseAction, setNfseAction] = useState<{ kind: NfseActionKind; document: { id: string; number: string } } | null>(null);
  // Mesma chave do botão de NFS-e da linha: o estado vem do cache compartilhado, sem outra requisição.
  const nfseState = useQuery({ queryKey: ['nfse-state', companyId, nfse?.saleId], queryFn: () => api.nfseState(companyId, nfse!.saleId), enabled: !!nfse?.confirmed, staleTime: 30_000 });
  const queryClient = useQueryClient();
  const substitution = nfse?.confirmed ? nfseState.data?.substitution ?? null : null;
  const discardSubstitution = useMutation({ mutationFn: (documentId: string) => api.discardNfseSubstitution(companyId, documentId),
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: ['nfse-state', companyId, nfse?.saleId] }),
    onError: cause => nfse?.onNotice(cause instanceof Error && cause.message ? cause.message : 'Não foi possível desistir da substituição.') });
  const menu = useDropdown();
  const { open, close, triggerRef, panelRef } = menu;
  const menuId = useId();
  const [position, setPosition] = useState<CSSProperties>();

  // Posiciona fora da rolagem da tabela para o painel não aumentar sua altura nem ser recortado.
  useLayoutEffect(() => {
    if (!open) return;

    let anchor: DOMRect | undefined;
    const place = () => {
      const trigger = triggerRef.current;
      const panel = panelRef.current;
      if (!trigger || !panel) return;

      const rect = trigger.getBoundingClientRect();
      anchor = rect;
      const { clientHeight, clientWidth } = document.documentElement;
      const gap = 8;
      const below = clientHeight - rect.bottom - 2 * gap;
      const above = rect.top - 2 * gap;
      const panelHeight = panel.scrollHeight + panel.offsetHeight - panel.clientHeight;
      const opensAbove = panelHeight > below && above > below;

      setPosition({
        top: opensAbove ? 'auto' : rect.bottom + gap,
        bottom: opensAbove ? clientHeight - rect.top + gap : 'auto',
        left: Math.max(gap, Math.min(rect.right, clientWidth - gap) - panel.offsetWidth),
        maxHeight: Math.max(0, opensAbove ? above : below),
      });
    };

    const closeOnScroll = (event: Event) => {
      const trigger = triggerRef.current;
      if (!trigger || !anchor || !(event.target instanceof Node) || !event.target.contains(trigger)) return;

      const rect = trigger.getBoundingClientRect();
      if (rect.top !== anchor.top || rect.left !== anchor.left) close();
    };

    place();
    window.addEventListener('resize', place);
    window.addEventListener('scroll', closeOnScroll, true);
    return () => {
      window.removeEventListener('resize', place);
      window.removeEventListener('scroll', closeOnScroll, true);
    };
  }, [open, close, triggerRef, panelRef]);

  const documents = nfse?.confirmed ? nfseState.data?.activeDocuments ?? [] : [];
  /** Com cancelamento ou substituição em curso, a nota só pode ser baixada. */
  const nfseIdle = !nfseState.data?.inProgress;
  /** Substituir obedece à trava da empresa (D8); cancelar não entra nela. */
  const substitutionAllowed = nfseIdle && !nfseState.data?.companyLocked;
  if (!actions.edit && !actions.remove && !actions.discard && !actions.finance && !documents.length) return null;
  const label = `Ações da venda #${orderCode}`;
  const choose = (action: () => void) => { close(); action(); };
  const goToFinance = () => navigate(saleFinancePath(orderCode));
  const numbered = (text: string, number: string) => documents.length > 1 ? `${text} nº ${number}` : text;
  const saveXml = async (id: string, number: string) => {
    try { download(await api.nfseXml(companyId, id), `nfse-${number.replace(/[^0-9A-Za-z-]/g, '')}.xml`); }
    catch (cause) { nfse?.onNotice(cause instanceof Error && cause.message ? cause.message : 'Não foi possível baixar o XML da NFS-e.'); }
  };
  // stopPropagation: o clique no ⋯ não pode abrir a linha da tabela (D15).
  return <div ref={menu.rootRef} className={`dropdown sale-actions ${className}`} onClick={(event) => event.stopPropagation()}>
    <button ref={triggerRef} type="button" className="sale-actions__trigger" aria-haspopup="menu" aria-expanded={open} aria-controls={menuId} aria-label={label}
      onClick={() => (open ? close() : menu.openAt('first'))} onKeyDown={menu.onTriggerKeyDown}>
      <MoreHorizontal size={18} aria-hidden="true" />
    </button>
    <div id={menuId} ref={panelRef} role="menu" aria-label={label} className={`dropdown-panel sale-actions__menu${open ? ' is-open' : ''}`} style={position} inert={!open}>
      {actions.edit && <button type="button" role="menuitem" className="dropdown-item" onClick={() => choose(onEdit)}>Editar</button>}
      {actions.finance && <button type="button" role="menuitem" className="dropdown-item" onClick={() => choose(goToFinance)}>Ir para o financeiro</button>}
      {actions.remove && <button type="button" role="menuitem" className="dropdown-item" onClick={() => choose(() => onDelete(triggerRef.current))}>Excluir</button>}
      {actions.discard && <button type="button" role="menuitem" className="dropdown-item" onClick={() => choose(() => onDiscard(triggerRef.current))}>Descartar rascunho</button>}
      {documents.map((document, index) => <Fragment key={document.id}>
        {(index > 0 || actions.edit || actions.finance || actions.remove || actions.discard) && <div role="separator" className="dropdown-separator" />}
        <button type="button" role="menuitem" className="dropdown-item" onClick={() => choose(() => void saveXml(document.id, document.number))}>{numbered('Baixar XML da NFS-e', document.number)}</button>
        {substitutionAllowed && nfse?.permissions.correct && document.canSubstitute && <button type="button" role="menuitem" className="dropdown-item" onClick={() => choose(() => setNfseAction({ kind: 'substitute', document }))}>{numbered('Substituir NFS-e', document.number)}</button>}
        {nfseIdle && nfse?.permissions.correct && substitution?.documentId === document.id && <button type="button" role="menuitem" className="dropdown-item" disabled={discardSubstitution.isPending} onClick={() => choose(() => discardSubstitution.mutate(substitution.documentId))}>{numbered('Desistir da substituição', document.number)}</button>}
        {nfseIdle && nfse?.permissions.cancel && document.canCancel && <button type="button" role="menuitem" className="dropdown-item" onClick={() => choose(() => setNfseAction({ kind: 'cancel', document }))}>{numbered('Cancelar NFS-e', document.number)}</button>}
      </Fragment>)}
    </div>
    {nfse && nfseAction && createPortal(<NfseActionDialog companyId={companyId} saleId={nfse.saleId} document={nfseAction.document} kind={nfseAction.kind} onClose={() => setNfseAction(null)} />, window.document.body)}
  </div>;
}
