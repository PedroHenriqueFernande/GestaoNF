import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ArrowDownUp, ArrowUpRight, ChevronLeft, ChevronRight, GripVertical, LoaderCircle } from 'lucide-react';
import type { CrmOpportunity, CrmOpportunityList, CrmStatus } from '../../api/client';
import { CRM_STATUSES, money, originLabel, statusLabel } from './crm-utils';
import { STATUS_REORDER_SHORTCUTS, type CrmStatusOrder } from './useCrmStatusOrder';

export const KANBAN_PAGE_SIZE = 15;

export type KanbanColumn = {
  data?: CrmOpportunityList;
  isPending: boolean;
  isError: boolean;
  retry: () => void;
};

type Props = {
  columns: ReadonlyMap<CrmStatus, KanbanColumn>;
  statusOrder: CrmStatusOrder;
  pages: Partial<Record<CrmStatus, number>>;
  statusFilter?: CrmStatus;
  pendingId?: string;
  companyName: (companyId: string) => string | undefined;
  canMove: (card: CrmOpportunity) => boolean;
  /** Empresas só em leitura (RN-24): o card é esmaecido. */
  readOnlyIds: ReadonlySet<string>;
  onOpen: (card: CrmOpportunity) => void;
  onMove: (card: CrmOpportunity, status: CrmStatus) => Promise<boolean>;
  onPage: (status: CrmStatus, page: number) => void;
};

export function CrmKanban({ columns, statusOrder, pages, statusFilter, pendingId, companyName, canMove, readOnlyIds, onOpen, onMove, onPage }: Props) {
  const drag = useRef<CrmOpportunity | null>(null);
  const [draggedId, setDraggedId] = useState<string>();
  const [destination, setDestination] = useState<CrmStatus>();
  const [confirmedDrop, setConfirmedDrop] = useState<{
    cardId: string;
    column: HTMLElement;
    status: CrmStatus;
    page: number;
    heightBefore: number;
    dataBefore: CrmOpportunityList | undefined;
  }>();

  useLayoutEffect(() => {
    if (!confirmedDrop) return;
    const { cardId, column, status, page, heightBefore, dataBefore } = confirmedDrop;
    const target = columns.get(status);
    if (!column.isConnected || (pages[status] ?? 0) !== page || !target || target.isError) {
      setConfirmedDrop(undefined);
      return;
    }
    if (!target.data?.items.some((card) => card.id === cardId)) {
      if (target.data !== dataBefore) setConfirmedDrop(undefined);
      return;
    }

    setConfirmedDrop(undefined);
    const { height, bottom } = column.getBoundingClientRect();
    const overflow = Math.ceil(bottom - document.documentElement.clientHeight);
    if (height <= heightBefore || overflow <= 0) return;

    const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    window.scrollBy({ top: overflow, behavior: reduceMotion ? 'instant' : 'smooth' });
  }, [columns, confirmedDrop, pages]);

  function clearDrag() {
    drag.current = null;
    setDraggedId(undefined);
    setDestination(undefined);
  }

  function canDrop(status: CrmStatus) {
    const card = drag.current;
    return card && card.commercialStatus !== status && !pendingId && canMove(card);
  }

  return <div className="crm-kanban" aria-label="Quadro de negociações por situação" role="region" tabIndex={0}>
    {statusOrder.statuses.map(({ value, label }) => {
      const columnData = columns.get(value);
      if (!columnData) return null;
      const visible = !statusFilter || statusFilter === value;
      return <section key={value} aria-label={label}
        className={'crm-kanban__column crm-stage--' + value.toLowerCase() + statusOrder.classes(value) + (destination === value ? ' is-drop-target' : '')}
        onDragOver={(event) => {
          if (statusOrder.over(event, value)) return;
          if (!canDrop(value)) return;
          event.preventDefault();
          event.dataTransfer.dropEffect = 'move';
          setDestination(value);
        }}
        onDragLeave={(event) => {
          if (event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget)) return;
          statusOrder.leave(event, value);
          setDestination((current) => current === value ? undefined : current);
        }}
        onDrop={async (event) => {
          if (statusOrder.drop(event, value)) return;
          if (!canDrop(value) || !drag.current) return;
          event.preventDefault();
          const card = drag.current;
          const column = event.currentTarget;
          const heightBefore = column.getBoundingClientRect().height;
          clearDrag();
          setConfirmedDrop(undefined);
          const moved = await onMove(card, value);
          if (moved && visible) {
            setConfirmedDrop({
              cardId: card.id, column, status: value, page: pages[value] ?? 0,
              heightBefore, dataBefore: columnData.data,
            });
          }
        }}>
        <header className="crm-kanban__column-header" draggable tabIndex={0}
          aria-keyshortcuts={STATUS_REORDER_SHORTCUTS}
          aria-label={`Reordenar coluna ${label}`}
          title="Arraste para reordenar ou use Alt + seta"
          onDragStart={(event) => statusOrder.start(event, value)}
          onDragEnd={statusOrder.end}
          onKeyDown={(event) => statusOrder.keyDown(event, value)}>
          <GripVertical className="crm-kanban__column-grip" size={15} aria-hidden="true" />
          <h3>{label}</h3>
          {visible && columnData.data && <span>{columnData.data.total}</span>}
        </header>
        {visible ? <KanbanColumnContent column={columnData} label={label} page={pages[value] ?? 0}
          onPage={(page) => onPage(value, page)}>
          {(card) => {
            const moving = pendingId === card.id;
            const editable = canMove(card);
            return <li key={card.id} className={'crm-kanban__card' + (moving || draggedId === card.id ? ' is-moving' : '') + (readOnlyIds.has(card.companyId) ? ' is-readonly' : '')}
              aria-busy={moving}>
              <div className="crm-kanban__card-top">
                <button type="button" className="crm-kanban__open" onClick={() => onOpen(card)} disabled={moving}
                  aria-label={'Abrir negociação de ' + card.lead.name}>
                  <strong>{card.lead.name}</strong><ArrowUpRight size={14} aria-hidden="true" />
                </button>
                {editable && <span className="crm-kanban__handle" aria-hidden="true" draggable={!pendingId}
                  onDragStart={(event) => {
                    if (pendingId) { event.preventDefault(); return; }
                    event.dataTransfer.setData('text/plain', card.id);
                    event.dataTransfer.effectAllowed = 'move';
                    const preview = event.currentTarget.closest('.crm-kanban__card');
                    if (preview) event.dataTransfer.setDragImage(preview, 20, 15);
                    drag.current = card;
                    setDraggedId(card.id);
                  }} onDragEnd={clearDrag}><GripVertical size={17} /></span>}
              </div>
              <div className="crm-kanban__card-details">
                {companyName(card.companyId) && <small className="crm-card__company">{companyName(card.companyId)}</small>}
                {card.lead.organizationName && <small>{card.lead.organizationName}</small>}
                <span>{card.title}</span>
                <small>{originLabel(card.origin)}</small>
              </div>
              <footer className="crm-kanban__card-footer">
                <strong>{money(card.servicePrice)}</strong>
                {editable && <label className="crm-kanban__move">
                  {moving ? <LoaderCircle className="is-spinning" size={15} aria-hidden="true" /> : <ArrowDownUp size={14} aria-hidden="true" />}
                  <select aria-label={'Mover negociação de ' + card.lead.name} value="" disabled={!!pendingId}
                    onChange={(event) => {
                      const next = CRM_STATUSES.find(({ value }) => value === event.target.value);
                      if (next) void onMove(card, next.value);
                    }}>
                    <option value="" disabled>{moving ? 'Movendo…' : 'Mover'}</option>
                    {CRM_STATUSES.filter(({ value }) => value !== card.commercialStatus)
                      .map(({ value }) => <option key={value} value={value}>{statusLabel(value)}</option>)}
                  </select>
                </label>}
              </footer>
            </li>;
          }}
        </KanbanColumnContent> : <p className="crm-kanban__empty">Fora do filtro atual</p>}
      </section>;
    })}
  </div>;
}

function KanbanColumnContent({ column, label, page, onPage, children }: {
  column: KanbanColumn;
  label: string;
  page: number;
  onPage: (page: number) => void;
  children: (card: CrmOpportunity) => React.ReactNode;
}) {
  const total = column.data?.total;
  const lastPage = Math.max(0, Math.ceil((total ?? 0) / KANBAN_PAGE_SIZE) - 1);
  useEffect(() => {
    if (total !== undefined && page > lastPage) onPage(lastPage);
  }, [lastPage, onPage, page, total]);

  if (column.isPending) return <p className="crm-kanban__empty" role="status">Carregando…</p>;
  if (column.isError) return <div className="crm-kanban__empty" role="alert">
    <p>Não foi possível carregar esta coluna.</p>
    <button type="button" onClick={column.retry}>Tentar novamente</button>
  </div>;
  return <>
    {column.data?.items.length
      ? <ul className="crm-kanban__cards">{column.data.items.map(children)}</ul>
      : <p className="crm-kanban__empty">Sem negociações</p>}
    {(lastPage > 0 || page > 0) && <footer className="crm-kanban__pagination">
      <button type="button" aria-label={'Página anterior em ' + label} disabled={page === 0} onClick={() => onPage(page - 1)}><ChevronLeft size={16} /></button>
      <span>{Math.min(page, lastPage) + 1} de {lastPage + 1}</span>
      <button type="button" aria-label={'Próxima página em ' + label} disabled={page >= lastPage} onClick={() => onPage(page + 1)}><ChevronRight size={16} /></button>
    </footer>}
  </>;
}
