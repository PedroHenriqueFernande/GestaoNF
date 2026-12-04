import { useEffect, useRef, useState } from 'react';
import type { DragEvent, KeyboardEvent } from 'react';
import type { CrmStatus } from '../../api/client';
import { CRM_STATUSES } from './crm-utils';

const defaultOrder = CRM_STATUSES.map(({ value }) => value);
export const STATUS_REORDER_SHORTCUTS = 'Alt+ArrowLeft Alt+ArrowRight';

function readOrder(key: string): CrmStatus[] {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(key) ?? 'null');
    if (Array.isArray(saved)) {
      const known = saved.filter((value): value is CrmStatus => defaultOrder.includes(value));
      return [...new Set([...known, ...defaultOrder])];
    }
  } catch {
    // A ordem padrão também funciona quando o navegador bloqueia o armazenamento.
  }
  return defaultOrder;
}

export function useCrmStatusOrder(userId: string) {
  const storageKey = 'gestaonf.crm.statusOrder.' + userId;
  const [order, setOrder] = useState(() => readOrder(storageKey));
  const activeDrag = useRef<CrmStatus | null>(null);
  const [source, setSource] = useState<CrmStatus>();
  const [target, setTarget] = useState<CrmStatus>();

  useEffect(() => {
    try { localStorage.setItem(storageKey, JSON.stringify(order)); } catch { /* Preferência disponível nesta sessão. */ }
  }, [order, storageKey]);

  function reorder(from: CrmStatus, to: CrmStatus) {
    if (from === to) return;
    setOrder((current) => {
      const next = current.filter((value) => value !== from);
      next.splice(current.indexOf(to), 0, from);
      return next;
    });
  }

  function end() {
    activeDrag.current = null;
    setSource(undefined);
    setTarget(undefined);
  }

  function start(event: DragEvent<HTMLElement>, status: CrmStatus) {
    event.dataTransfer.effectAllowed = 'move';
    event.dataTransfer.setData('application/x-gestaonf-crm-status', status);
    activeDrag.current = status;
    setSource(status);
  }

  function over(event: DragEvent<HTMLElement>, status: CrmStatus) {
    if (!activeDrag.current) return false;
    if (activeDrag.current !== status) {
      event.preventDefault();
      event.dataTransfer.dropEffect = 'move';
      setTarget(status);
    } else {
      setTarget(undefined);
    }
    return true;
  }

  function leave(event: DragEvent<HTMLElement>, status: CrmStatus) {
    if (event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget)) return;
    setTarget((current) => current === status ? undefined : current);
  }

  function drop(event: DragEvent<HTMLElement>, status: CrmStatus) {
    const from = activeDrag.current;
    if (!from) return false;
    event.preventDefault();
    end();
    reorder(from, status);
    return true;
  }

  function keyDown(event: KeyboardEvent<HTMLElement>, status: CrmStatus) {
    if (!event.altKey || (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight')) return;
    event.preventDefault();
    const direction = event.key === 'ArrowLeft' ? -1 : 1;
    const next = order[order.indexOf(status) + direction];
    if (!next) return;
    const focused = event.currentTarget;
    reorder(status, next);
    window.requestAnimationFrame(() => { if (focused.isConnected) focused.focus({ preventScroll: true }); });
  }

  function classes(status: CrmStatus) {
    if (source === status) return ' is-status-dragging';
    if (target !== status || !source) return '';
    return order.indexOf(source) < order.indexOf(status) ? ' is-status-drop-after' : ' is-status-drop-before';
  }

  const statuses = [...CRM_STATUSES].sort((left, right) => order.indexOf(left.value) - order.indexOf(right.value));
  return { statuses, start, end, over, leave, drop, keyDown, classes };
}

export type CrmStatusOrder = ReturnType<typeof useCrmStatusOrder>;
