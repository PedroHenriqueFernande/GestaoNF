import { useEffect, useRef } from 'react';
import './nero-peek.css';

/*
 * Nero espiando por cima do card de perfil, com as mãos na borda e os olhos
 * seguindo o mouse. Camadas (do fundo para a frente): corpo sem olhos, olhos
 * desenhados aqui, o card (o botão do perfil) e os polegares na face do card.
 * Medidas em px do render 202×250, exibido a 1/3 (3 px de render = 1 px de tela).
 */
const EYES_CENTER = { x: 100.6 / 3, y: 79.6 / 3 }; // ponto médio dos olhos, em px de tela, a partir do canto da figura
const MAX = { side: 4.9, vertical: 2.5 };          // deslocamento máximo recomendado, em px do render
const REACH = 240;                                 // distância (px de tela) em que o olhar satura

export function NeroPeek() {
  const figureRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const figure = figureRef.current;
    if (!figure || !window.matchMedia('(pointer: fine)').matches) return;

    const target = { x: 0, y: 0 };
    const current = { x: 0, y: 0 };
    let frame = 0;

    const render = () => {
      current.x += (target.x - current.x) * 0.2;
      current.y += (target.y - current.y) * 0.2;
      figure.style.setProperty('--eye-x', `${current.x.toFixed(2)}px`);
      figure.style.setProperty('--eye-y', `${current.y.toFixed(2)}px`);
      frame = Math.abs(target.x - current.x) + Math.abs(target.y - current.y) > 0.02 ? requestAnimationFrame(render) : 0;
    };

    const onMove = (event: PointerEvent) => {
      const box = figure.getBoundingClientRect();
      const dx = event.clientX - (box.left + EYES_CENTER.x);
      const dy = event.clientY - (box.top + EYES_CENTER.y);
      const scale = 1 / Math.max(Math.hypot(dx, dy), REACH);
      target.x = MAX.side * dx * scale;
      target.y = MAX.vertical * dy * scale;
      if (!frame) frame = requestAnimationFrame(render);
    };

    window.addEventListener('pointermove', onMove, { passive: true });

    // Piscada de vez em quando.
    let blinkTimer = 0;
    const scheduleBlink = () => {
      blinkTimer = window.setTimeout(() => {
        figure.classList.add('is-blinking');
        window.setTimeout(() => figure.classList.remove('is-blinking'), 180);
        scheduleBlink();
      }, 2600 + Math.random() * 3800);
    };
    if (!window.matchMedia('(prefers-reduced-motion: reduce)').matches) scheduleBlink();

    return () => {
      window.removeEventListener('pointermove', onMove);
      cancelAnimationFrame(frame);
      window.clearTimeout(blinkTimer);
    };
  }, []);

  return <>
    <div className="nero-peek nero-peek--back" aria-hidden="true">
      <div ref={figureRef} className="nero-peek__figure">
        <img src="/nero-card-tras.webp" alt="" draggable={false} />
        <div className="nero-peek__eyes">
          <span className="nero-peek__eye nero-peek__eye--left"><span className="nero-peek__pupil" /></span>
          <span className="nero-peek__eye nero-peek__eye--right"><span className="nero-peek__pupil" /></span>
        </div>
      </div>
    </div>
    <div className="nero-peek nero-peek--front" aria-hidden="true">
      <img src="/nero-card-frente.webp" alt="" draggable={false} />
    </div>
  </>;
}
