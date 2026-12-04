import type { MouseEvent } from 'react';

/** Usa a mesma ação de abertura do botão, sem interferir nos controles da linha. */
export function openListItem(event: MouseEvent<HTMLElement>) {
  if (event.defaultPrevented || !(event.target instanceof Element)) return;
  if (event.target.closest('button, a, input, select, textarea, label, summary, [role="button"], [contenteditable]:not([contenteditable="false"])')) return;

  const trigger = event.currentTarget.querySelector<HTMLButtonElement>('[data-row-open]:not(:disabled)');
  trigger?.focus({ preventScroll: true });
  trigger?.click();
}
