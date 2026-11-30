/**
 * Campos travados (`readOnly`) não recebem foco pelo clique do mouse: sem barrinha de texto
 * nem destaque de campo ativo. O cursor de bloqueado vem do CSS global (styles.css).
 * Pelo teclado (Tab) o campo continua alcançável, para leitores de tela.
 */
export function installLockedFieldGuard(target: Document = document) {
  const guard = (event: MouseEvent) => {
    const field = event.target;
    if ((field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement) && field.readOnly) event.preventDefault();
  };
  target.addEventListener('mousedown', guard, true);
  return () => target.removeEventListener('mousedown', guard, true);
}
