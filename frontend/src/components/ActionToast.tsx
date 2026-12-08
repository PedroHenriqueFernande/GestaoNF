import { createContext, useContext, useState } from 'react';
import type { AnimationEvent, ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Bell, X } from 'lucide-react';
import './action-toast.css';

/** Elemento do header onde as notificações da tela são exibidas (fornecido pelo WorkspaceLayout). */
export const HeaderNoticeSlot = createContext<HTMLElement | null>(null);

export type ActionNotice = {
  /** Troque a chave para reapresentar a mesma mensagem com a animação de entrada. */
  id?: string | number;
  /** Contexto curto (tela ou resultado). Sem `message`, vira o texto principal. */
  title: string;
  message?: string;
  tone?: 'info' | 'success' | 'error';
  /** Tempo, em ms, até a tela retirar a notificação: desenha a barra de contagem. Omita se ela não sai sozinha. */
  duration?: number;
  action?: ReactNode;
  onDismiss?: () => void;
};

function SuccessGlyph() {
  return <svg viewBox="0 0 24 24" width="19" height="19" fill="none" stroke="currentColor" strokeWidth="2.8" strokeLinecap="round" strokeLinejoin="round">
    <path className="header-toast__draw" pathLength={1} d="M5 12.5l4.5 4.5L19 7.5" />
  </svg>;
}

function ErrorGlyph() {
  return <svg viewBox="0 0 24 24" width="19" height="19" fill="none" stroke="currentColor" strokeWidth="2.8" strokeLinecap="round">
    <path className="header-toast__draw" pathLength={1} d="M12 5v9" />
    <circle className="header-toast__dot" cx="12" cy="19" r="1.6" fill="currentColor" stroke="none" />
  </svg>;
}

/**
 * Notificação de resultado de ação. Fica no espaço livre do header e mantém a
 * última mensagem durante a animação de saída quando `notice` volta a null.
 */
export function ActionToast({ notice }: { notice: ActionNotice | null }) {
  const slot = useContext(HeaderNoticeSlot);
  const [shown, setShown] = useState(notice);
  const [leaving, setLeaving] = useState(false);

  // Estado derivado da prop: atualiza no mesmo render, sem efeito intermediário.
  if (notice && notice !== shown) { setShown(notice); if (leaving) setLeaving(false); }
  if (!notice && shown && !leaving) setLeaving(true);

  if (!shown) return null;
  const tone = shown.tone ?? 'info';
  const headline = shown.message ?? shown.title;
  const key = shown.id ?? `${shown.title}\u0000${shown.message ?? ''}`;

  function finish(event: AnimationEvent<HTMLDivElement>) {
    if (leaving && event.target === event.currentTarget && event.animationName.startsWith('header-toast-out')) {
      setShown(null);
      setLeaving(false);
    }
  }

  const card = <div key={key} className={`header-toast header-toast--${tone}${leaving ? ' is-leaving' : ''}${slot ? '' : ' header-toast--floating'}`}
    role={tone === 'error' ? 'alert' : 'status'} onAnimationEnd={finish}>
    <span className="header-toast__icon" aria-hidden="true">
      {tone === 'success' ? <SuccessGlyph /> : tone === 'error' ? <ErrorGlyph /> : <Bell className="header-toast__bell" size={18} strokeWidth={2.3} />}
    </span>
    <div className="header-toast__text">
      {shown.message !== undefined && <span className="header-toast__eyebrow">{shown.title}</span>}
      <p className="header-toast__message" title={headline}>{headline}</p>
    </div>
    {(shown.action || shown.onDismiss) && <div className="header-toast__actions">
      {shown.action}
      {shown.onDismiss && <button type="button" className="header-toast__close" aria-label="Fechar notificação" data-workspace-close onClick={shown.onDismiss}><X size={16} aria-hidden="true" /></button>}
    </div>}
    {!!shown.duration && !leaving &&<span className="header-toast__timer" style={{ animationDuration: `${shown.duration}ms` }} aria-hidden="true" />}
  </div>;

  return slot ? createPortal(card, slot) : card;
}
