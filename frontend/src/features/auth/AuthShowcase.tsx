import { Bot, CheckCheck, FileText, Play } from 'lucide-react';
import type { CSSProperties } from 'react';

/** Alturas das barras da onda do áudio (0–1), fixas para o desenho não mudar a cada render. */
const WAVE = [0.35, 0.6, 0.9, 0.5, 0.75, 1, 0.55, 0.3, 0.7, 0.95, 0.65, 0.4, 0.8, 0.5, 0.9, 0.6, 0.35, 0.7, 0.45, 0.25, 0.5, 0.3, 0.6, 0.4];

/**
 * Ilustração do lado esquerdo da tela de acesso, feita com os mesmos elementos do sistema
 * (cartão branco, borda, cor primária): o pedido por áudio ao Nero e a resposta com a NFS-e.
 * É decorativa para leitores de tela (um rótulo descreve a cena inteira).
 */
export function AuthShowcase() {
  return (
    <div
      className="showcase"
      role="img"
      aria-label="Exemplo de conversa: a pessoa pede ao Nero, por áudio no WhatsApp, para lançar uma venda e emitir a nota; o Nero responde com a venda lançada e o PDF da NFS-e autorizada."
    >
      <header className="showcase__head" aria-hidden="true">
        <span className="showcase__avatar"><Bot size={16} strokeWidth={2.2} /></span>
        <span>
          <strong>Nero</strong>
          <small>Assistente no WhatsApp</small>
        </span>
      </header>

      <div className="showcase__thread" aria-hidden="true">
        <div className="showcase__msg showcase__msg--out">
          <span className="showcase__play"><Play size={11} fill="currentColor" strokeWidth={0} /></span>
          <span className="showcase__wave">
            {WAVE.map((height, index) => <b key={index} style={{ '--h': height } as CSSProperties} />)}
          </span>
          <span className="showcase__time">0:07</span>
        </div>
        <p className="showcase__transcript">“Nero, lança a venda de R$ 1.250 pro Estúdio Aurora e emite a nota.”</p>

        <div className="showcase__reply">
          <div className="showcase__typing"><b /><b /><b /></div>
          <div className="showcase__msg showcase__msg--in">
            <p>Pronto. Lancei a venda nº 0142 e emiti a nota:</p>
            <div className="showcase__doc">
              <span className="showcase__doc-icon"><FileText size={17} /></span>
              <span className="showcase__doc-text">
                <strong>NFS-e nº 000184.pdf</strong>
                <small>Estúdio Aurora · R$ 1.250,00</small>
              </span>
              <span className="showcase__badge">Autorizada</span>
            </div>
            <span className="showcase__meta">11:49 <CheckCheck size={13} /></span>
          </div>
        </div>
      </div>
    </div>
  );
}
