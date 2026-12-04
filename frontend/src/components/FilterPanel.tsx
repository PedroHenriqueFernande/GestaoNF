import { useEffect, useId, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { ChevronDown, Filter } from 'lucide-react';
import './filter-panel.css';

export function useFilterPanel() {
  const id = useId();
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  return { id, open, setOpen, triggerRef };
}

type FilterPanelControl = ReturnType<typeof useFilterPanel>;

export function countAppliedFilters(filters: object, defaults: Record<string, unknown> = {}) {
  return Object.entries(filters).filter(([key, value]) =>
    value !== undefined && value !== null && value !== '' && value !== 'ALL' && value !== defaults[key],
  ).length;
}

export function FilterButton({ control, count = 0 }: { control: FilterPanelControl; count?: number }) {
  return <button ref={control.triggerRef} id={control.id + '-trigger'} type="button" className="button button--primary filter-panel-toggle"
    aria-controls={control.id} aria-expanded={control.open} onClick={() => control.setOpen((open) => !open)}>
    <Filter size={15} aria-hidden="true" /> Filtrar
    {count > 0 && <span className="filter-panel-toggle__count" aria-label={count === 1 ? '1 filtro ativo' : count + ' filtros ativos'}>{count}</span>}
    <ChevronDown className="filter-panel-toggle__arrow" size={13} aria-hidden="true" />
  </button>;
}

export function FilterPanel({ control, children, standalone }: { control: FilterPanelControl; children: ReactNode; standalone?: boolean }) {
  const panelRef = useRef<HTMLElement>(null);
  useEffect(() => {
    if (!control.open) return;
    const panel = panelRef.current;
    const field = panel?.querySelector<HTMLElement>('input:not([type="hidden"]):not(:disabled), select:not(:disabled), button:not(:disabled)');
    field?.focus({ preventScroll: true });
  }, [control.open]);

  return <section id={control.id} ref={panelRef}
    className={'filter-panel' + (control.open ? ' is-open' : '') + (standalone ? ' filter-panel--standalone' : '')}
    aria-labelledby={control.id + '-trigger'} aria-hidden={!control.open} inert={!control.open}
    onKeyDown={(event) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      event.preventDefault();
      control.setOpen(false);
      control.triggerRef.current?.focus({ preventScroll: true });
    }}>
    <div className="filter-panel__clip"><div className="filter-panel__body">{children}</div></div>
  </section>;
}
