import { useCallback, useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { SupportPanel } from './SupportPanel';
import ninaSprite from './nina-sprite.webp';
import './support.css';

const EXIT_MS = 180;

/** `companyId` é só o contexto da tela (empresa única). Sem ele a ajuda segue disponível e a empresa da conversa é escolhida no painel. */
export function SupportWidget({ companyId, userId }: { companyId?: string; userId: string }) {
  const [open, setOpen] = useState(false);
  const [mounted, setMounted] = useState(false);
  // A Nina só volta ao repouso animando depois de ter sido aberta uma vez; antes disso fica parada no primeiro quadro.
  const [played, setPlayed] = useState(false);
  const fabRef = useRef<HTMLButtonElement>(null);

  // Mantém o painel montado durante a animação de saída.
  useEffect(() => {
    if (open) { setMounted(true); setPlayed(true); return; }
    const timer = window.setTimeout(() => setMounted(false), EXIT_MS);
    return () => window.clearTimeout(timer);
  }, [open]);

  // No celular o botão fica oculto com o painel aberto; o foco volta a ele só depois de reaparecer.
  const close = useCallback(() => {
    setOpen(false);
    window.requestAnimationFrame(() => fabRef.current?.focus());
  }, []);

  function onFabKeyDown(event: KeyboardEvent) {
    if (open && event.key === 'Escape' && !event.defaultPrevented) close();
  }

  const nina = open ? 'open' : played ? 'closing' : 'rest';
  return <>
    {mounted && <SupportPanel key={userId} userId={userId} companyId={companyId} closing={!open} onClose={close} />}
    <button ref={fabRef} type="button" className="support-fab" data-open={open} data-nina={nina} aria-label={open ? 'Fechar ajuda' : 'Abrir ajuda com a Nina'} aria-expanded={open} aria-controls={mounted ? 'support-panel' : undefined} title={open ? 'Fechar ajuda' : 'Nina, assistente virtual'} onKeyDown={onFabKeyDown} onClick={() => setOpen((value) => !value)}>
      <span className="support-fab__nina" aria-hidden="true"><img src={ninaSprite} alt="" width={4800} height={216} draggable={false} /></span>
    </button>
  </>;
}
