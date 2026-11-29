import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { api, ApiError, type SaleDetail, type SaleInput } from '../../api/client';
import { setLeaveGuard } from '../../components/leave-guard';
import { draftKey, requestKey, sameDraft, type DraftRequest } from './sale-draft';

export type SaveState =
  | { kind: 'idle' | 'needs-customer' | 'denied' | 'pending' | 'saving' | 'conflict' | 'gone' | 'locked' }
  | { kind: 'invalid'; fieldId: string; label: string }
  | { kind: 'saved'; at: Date }
  | { kind: 'error'; message: string };

type Pause = { kind: 'denied' | 'error' | 'conflict'; key: string };

export const LEAVE_MESSAGE = 'Há alterações não salvas. Sair mesmo assim?';
const DEBOUNCE_MS = 800;

function resting(request: DraftRequest): SaveState | null {
  switch (request.kind) {
    case 'needs-customer': return { kind: 'needs-customer' };
    case 'invalid': return { kind: 'invalid', ...request.issue };
    case 'denied': return { kind: 'denied' };
    case 'empty': return { kind: 'idle' };
    default: return null;
  }
}

/** Uma fila por sessão do editor. A versão só avança após uma gravação ou reconciliação válida. */
export function useSaleAutosave({ enabled, companyId, initial, request, onSaved, onDiscovered, onGone, onLocked }: {
  enabled: boolean; companyId: string; initial: SaleDetail | null; request: DraftRequest;
  onSaved: (sale: SaleDetail) => void; onDiscovered: (sale: SaleDetail) => void;
  onGone: () => void; onLocked: (sale: SaleDetail) => void;
}) {
  const [state, setState] = useState<SaveState>({ kind: 'idle' });
  const [immediateRequest, setImmediateRequest] = useState(0);
  const immediate = useRef(false);
  const alive = useRef(false);
  const saved = useRef(initial);
  const savedKey = useRef(initial && request.kind === 'ready' ? draftKey(request.input) : null);
  const savedAt = useRef<Date | null>(null);
  const latest = useRef(request);
  const callbacks = useRef({ onSaved, onDiscovered, onGone, onLocked });
  const creation = useRef<{ input: SaleInput; key: string } | null>(null);
  const uncertainPatch = useRef<SaleInput | null>(null);
  const inFlight = useRef<Promise<void> | null>(null);
  const timer = useRef<number | undefined>(undefined);
  const pause = useRef<Pause | null>(null);
  const stopped = useRef(false);
  const suspended = useRef(false);

  useLayoutEffect(() => {
    latest.current = request;
    callbacks.current = { onSaved, onDiscovered, onGone, onLocked };
  });

  const show = useCallback((next: SaveState) => { if (alive.current) setState(next); }, []);
  const clearTimer = useCallback(() => {
    window.clearTimeout(timer.current);
    timer.current = undefined;
  }, []);
  const unsaved = useCallback(() => {
    if (stopped.current) return false;
    const current = latest.current;
    if (pause.current?.kind === 'conflict' || inFlight.current || uncertainPatch.current || creation.current) return true;
    if (current.kind === 'empty') return current.dirty ?? false;
    return current.kind !== 'ready' || draftKey(current.input) !== savedKey.current;
  }, []);
  const settle = useCallback(() => {
    show(resting(latest.current) ?? (savedAt.current ? { kind: 'saved', at: savedAt.current } : { kind: 'idle' }));
  }, [show]);
  const halt = useCallback((kind: 'gone' | 'locked', sale?: SaleDetail) => {
    stopped.current = true;
    clearTimer();
    show({ kind });
    if (!alive.current) return;
    if (kind === 'gone') callbacks.current.onGone(); else if (sale) callbacks.current.onLocked(sale);
  }, [clearTimer, show]);
  const acknowledge = useCallback((sale: SaleDetail, input: SaleInput) => {
    saved.current = sale;
    savedKey.current = draftKey(input);
    savedAt.current = new Date();
    if (alive.current) callbacks.current.onSaved(sale);
  }, []);
  const block = useCallback((next: Extract<SaveState, { kind: 'error' }> | { kind: 'denied' | 'conflict' }, key = requestKey(latest.current)) => {
    pause.current = { kind: next.kind, key };
    clearTimer();
    show(next);
  }, [clearTimer, show]);

  const reconcile = useCallback(async (error: ApiError, input?: SaleInput): Promise<boolean> => {
    if (error.status === 404) { halt('gone'); return false; }
    if (error.status === 403) {
      const current = latest.current;
      const deniedKey = input ? draftKey(input) : requestKey(current);
      // Enquanto o corpo recusado estava em voo, o usuário pode ter preenchido outro válido.
      if (current.kind === 'ready' && draftKey(current.input) !== deniedKey) return true;
      block({ kind: 'denied' }, deniedKey);
      return false;
    }
    const sale = saved.current;
    if (!sale || (error.code !== 'VERSION_CONFLICT' && error.code !== 'SALE_LOCKED')) {
      block({ kind: 'error', message: error.status === 0 ? 'sem conexão com o sistema.' : error.message });
      return false;
    }
    try {
      const current = await api.sale(companyId, sale.id);
      if (current.status !== 'DRAFT') { halt('locked', current); return false; }
      if (input && error.code === 'VERSION_CONFLICT' && sameDraft(current, input)) {
        acknowledge(current, input);
        uncertainPatch.current = null;
        return true;
      }
      block({ kind: 'conflict' });
    } catch (cause) {
      if (cause instanceof ApiError && cause.status === 404) halt('gone');
      else if (cause instanceof ApiError && cause.status === 403) block({ kind: 'denied' });
      else block({ kind: 'error', message: 'não foi possível verificar a versão do pedido.' });
    }
    return false;
  }, [acknowledge, block, companyId, halt]);

  const run = useCallback(() => {
    if (inFlight.current) return inFlight.current;
    if (!enabled || !companyId || stopped.current || suspended.current || pause.current) return Promise.resolve();
    const work = async () => {
      while (!stopped.current && !suspended.current && !pause.current) {
        const current = latest.current;
        if (current.kind !== 'ready' || (!uncertainPatch.current && draftKey(current.input) === savedKey.current)) { settle(); return; }
        const previous = saved.current;
        const target = previous ? { sale: previous, input: uncertainPatch.current ?? current.input }
          : (creation.current ??= { key: crypto.randomUUID(), input: current.input });
        const { input } = target;
        const options = { keepalive: !alive.current };
        show({ kind: 'saving' });
        try {
          const sale = 'sale' in target
            ? await api.updateSale(companyId, target.sale.id, target.sale.version, input, options)
            : await api.createSale(companyId, input, target.key, options);
          if (stopped.current) return;
          if (sale.status !== 'DRAFT') { halt('locked', sale); return; }
          if (!previous && sale.version > 1 && !sameDraft(sale, input)) {
            block({ kind: 'conflict' });
            if (alive.current) callbacks.current.onDiscovered(sale);
            return;
          }
          acknowledge(sale, input);
          creation.current = null;
          uncertainPatch.current = null;
        } catch (cause) {
          if (stopped.current) return;
          const error = cause instanceof ApiError ? cause : new ApiError(0, 'Não foi possível salvar.');
          if (!previous && error.status >= 400 && error.status < 500) creation.current = null;
          if (previous) uncertainPatch.current = error.status === 0 || error.code === 'VERSION_CONFLICT' ? input : null;
          if (!await reconcile(error, input)) return;
        }
      }
    };
    const promise = work().finally(() => { inFlight.current = null; });
    inFlight.current = promise;
    return promise;
  }, [acknowledge, block, companyId, enabled, halt, reconcile, settle, show]);

  const key = requestKey(request);
  useEffect(() => {
    if (!enabled || !companyId || stopped.current || suspended.current) return;
    const delay = immediate.current ? 0 : DEBOUNCE_MS;
    immediate.current = false;
    clearTimer();
    const paused = pause.current;
    if (paused) {
      if (paused.kind === 'conflict' || paused.key === key || (paused.kind === 'denied' && latest.current.kind !== 'ready')) return;
      pause.current = null;
    }
    if (inFlight.current) return;
    const current = latest.current;
    if (current.kind !== 'ready' || (!uncertainPatch.current && draftKey(current.input) === savedKey.current)) { settle(); return; }
    if (delay === 0) { void run(); return; }
    show({ kind: 'pending' });
    timer.current = window.setTimeout(() => { timer.current = undefined; void run(); }, delay);
  }, [key, companyId, enabled, immediateRequest, clearTimer, settle, run, show]);

  const now = useCallback(() => {
    immediate.current = true;
    setImmediateRequest(value => value + 1);
  }, []);
  const blur = useCallback(() => {
    if (timer.current === undefined) return;
    clearTimer();
    void run();
  }, [clearTimer, run]);
  const retry = useCallback(() => {
    if (pause.current?.kind !== 'error') return;
    pause.current = null;
    void run();
  }, [run]);
  const flush = useCallback(async () => {
    clearTimer();
    await (inFlight.current ?? run());
    return { saved: !stopped.current && !pause.current && !unsaved(), sale: saved.current, active: alive.current && !stopped.current };
  }, [clearTimer, run, unsaved]);
  const suspend = useCallback(() => { suspended.current = true; clearTimer(); }, [clearTimer]);
  const resume = useCallback(() => { suspended.current = false; now(); }, [now]);
  const stop = useCallback(() => { stopped.current = true; clearTimer(); }, [clearTimer]);

  useLayoutEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      clearTimer();
      if (enabled && unsaved()) void run();
    };
  }, [clearTimer, enabled, run, unsaved]);

  useEffect(() => {
    if (!enabled) return;
    const release = setLeaveGuard(() => !unsaved() || window.confirm(LEAVE_MESSAGE));
    const beforeUnload = (event: BeforeUnloadEvent) => {
      if (unsaved()) {
        event.preventDefault();
        event.returnValue = '';
      }
    };
    window.addEventListener('beforeunload', beforeUnload);
    return () => { release(); window.removeEventListener('beforeunload', beforeUnload); };
  }, [enabled, unsaved]);

  return { state, now, blur, retry, flush, suspend, resume, stop, reconcile };
}
