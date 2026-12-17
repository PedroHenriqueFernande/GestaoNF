import { Bot, CheckCheck, Play, Wallet } from 'lucide-react';
import type { CSSProperties } from 'react';

/** Alturas das barras da onda do áudio (0–1), fixas para o desenho não mudar a cada render. */
const WAVE = [0.35, 0.6, 0.9, 0.5, 0.75, 1, 0.55, 0.3, 0.7, 0.95, 0.65, 0.4, 0.8, 0.5, 0.9, 0.6, 0.35, 0.7, 0.45, 0.25, 0.5, 0.3];

/** Padrão do QR ilustrativo: três marcadores de canto e um miolo pseudoaleatório determinístico. */
const QR_SIZE = 21;
function isFinder(x: number, y: number) {
  const inBox = (bx: number, by: number) => x >= bx && x < bx + 7 && y >= by && y < by + 7;
  return inBox(0, 0) || inBox(QR_SIZE - 7, 0) || inBox(0, QR_SIZE - 7);
}
function finderFilled(x: number, y: number) {
  const lx = x % (QR_SIZE - 7) === x ? x : x - (QR_SIZE - 7);
  const ly = y % (QR_SIZE - 7) === y ? y : y - (QR_SIZE - 7);
  const ring = lx === 0 || lx === 6 || ly === 0 || ly === 6;
  const core = lx >= 2 && lx <= 4 && ly >= 2 && ly <= 4;
  return ring || core;
}
const QR_CELLS: Array<[number, number]> = [];
for (let y = 0; y < QR_SIZE; y += 1) {
  for (let x = 0; x < QR_SIZE; x += 1) {
    const filled = isFinder(x, y) ? finderFilled(x, y) : ((x * 31 + y * 17 + x * y * 7) % 11) < 5;
    if (filled) QR_CELLS.push([x, y]);
  }
}

/**
 * Ilustração do lado esquerdo da tela de acesso, feita só com HTML/CSS:
 * o pedido por áudio ao Nero, a resposta e a NFS-e autorizada, em sequência.
 * É decorativa para leitores de tela (um rótulo descreve a cena inteira).
 */
export function AuthShowcase() {
  return (
    <div
      className="showcase"
      role="img"
      aria-label="Ilustração: a pessoa pede ao Nero, por áudio no WhatsApp, para lançar uma venda e emitir a nota; o Nero confirma, a NFS-e sai autorizada e o valor entra em contas a receber."
    >
      <div className="showcase__chat" aria-hidden="true">
        <header className="showcase__chat-head">
          <span className="showcase__avatar"><Bot size={17} strokeWidth={2.2} /></span>
          <span>
            <strong>Nero</strong>
            <small><i /> online</small>
          </span>
        </header>

        <div className="showcase__bubble showcase__bubble--out">
          <span className="showcase__play"><Play size={12} fill="currentColor" strokeWidth={0} /></span>
          <span className="showcase__wave">
            {WAVE.map((height, index) => (
              <b key={index} style={{ '--h': height, '--i': index } as CSSProperties} />
            ))}
          </span>
          <span className="showcase__time">0:07</span>
        </div>
        <p className="showcase__transcript">“Nero, lança a venda de R$ 1.250 pro Estúdio Aurora e emite a nota.”</p>

        <div className="showcase__typing"><b /><b /><b /></div>
        <div className="showcase__bubble showcase__bubble--in">
          <p><strong>Pronto.</strong> Venda nº 0142 lançada e nota fiscal emitida.</p>
          <span className="showcase__meta">11:49 <CheckCheck size={13} /></span>
        </div>
      </div>

      <article className="showcase__note" aria-hidden="true">
        <header className="showcase__note-head">
          <span className="showcase__note-tag">NFS-e</span>
          <span className="showcase__note-number">Nº 000184</span>
        </header>
        <p className="showcase__note-title">Nota Fiscal de Serviço eletrônica</p>
        <dl className="showcase__fields">
          <div><dt>Tomador</dt><dd>Estúdio Aurora Ltda</dd></div>
          <div><dt>Serviço</dt><dd>Consultoria em gestão</dd></div>
          <div className="showcase__total"><dt>Valor do serviço</dt><dd>R$ 1.250,00</dd></div>
        </dl>
        <footer className="showcase__note-foot">
          <svg viewBox={`0 0 ${QR_SIZE} ${QR_SIZE}`} shapeRendering="crispEdges">
            {QR_CELLS.map(([x, y]) => <rect key={`${x}-${y}`} x={x} y={y} width={1} height={1} />)}
          </svg>
          <span>
            <small>Chave de acesso</small>
            <code>3550 3082 1265 4000 0184</code>
          </span>
        </footer>
        <span className="showcase__stamp">Autorizada</span>
      </article>

      <div className="showcase__chip" aria-hidden="true">
        <span className="showcase__chip-icon"><Wallet size={15} /></span>
        <span>
          <small>Contas a receber</small>
          <strong>+ R$ 1.250,00</strong>
        </span>
      </div>
    </div>
  );
}
