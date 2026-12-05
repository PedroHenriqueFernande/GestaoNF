import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowDownToLine, RotateCcw } from 'lucide-react';
import { api, ApiError } from '../../api/client';
import type { ManualMovementResult } from '../../api/finance-manual.types';
import { RegistrationDialog } from '../../components/RegistrationDialog';
import { companyToday, currency, isCivilDate, shortDate } from './finance-utils';
import { useFinanceCommand } from './useFinanceCommand';
import './finance-manual.css';

type Action = 'settle' | 'reverse';
type Intent = { kind: 'settle'; effectiveOn: string } | { kind: 'reverse'; movementId: string; reason: string };

export function FinanceManualInstallmentDialog({ companyId, installmentId, initialAction, canSettle, canReverse, onClose, onChanged }: {
  companyId: string;
  installmentId: string;
  initialAction?: 'settle';
  canSettle: boolean;
  canReverse: boolean;
  onClose: () => void;
  onChanged: (message: string) => void;
}) {
  const id = useId();
  const queryClient = useQueryClient();
  const queryKey = ['finance-manual-installment', companyId, installmentId] as const;
  const detail = useQuery({ queryKey, queryFn: () => api.manualInstallment(companyId, installmentId) });
  const profile = useQuery({ queryKey: ['company', companyId], queryFn: () => api.company(companyId) });
  const [action, setAction] = useState<Action | undefined>(initialAction);
  const [effective, setEffective] = useState<string>();
  const [reason, setReason] = useState('');
  const [localError, setLocalError] = useState('');
  const [syncing, setSyncing] = useState(false);
  const actionField = useRef<HTMLInputElement>(null);
  const feedback = useRef<HTMLParagraphElement>(null);
  const retry = useRef<HTMLButtonElement>(null);
  const close = useRef<HTMLButtonElement>(null);
  const focusAfterAction = useRef(false);

  const command = useFinanceCommand<Intent, ManualMovementResult>(
    (input, key) => {
      if (input.kind === 'settle' ? !canSettle : !canReverse) throw new ApiError(403, 'O acesso à operação desta empresa foi alterado.');
      return input.kind === 'settle'
        ? api.settleManualInstallment(companyId, installmentId, input.effectiveOn, key)
        : api.reverseManualSettlement(companyId, installmentId, input.movementId, input.reason, key);
    },
    (_result, input) => {
      setAction(undefined);
      setEffective(undefined);
      setReason('');
      setSyncing(true);
      void queryClient.invalidateQueries({ queryKey }).finally(() => setSyncing(false));
      onChanged(input.kind === 'settle' ? 'Baixa registrada.' : 'Baixa estornada.');
      focusAfterAction.current = true;
    },
  );
  const payment = detail.data;
  const liveMovement = payment?.movements.find((movement) => movement.id === payment.liveMovementId);
  const today = profile.data ? companyToday(profile.data.timezone) : '';
  const date = effective ?? today;
  const locked = command.pending || command.uncertain || syncing;
  const showSettle = action === 'settle' && payment?.settlement === 'PENDING' && canSettle;
  const showReverse = action === 'reverse' && !!liveMovement && canReverse;
  const error = command.uncertain
    ? 'O resultado está pendente. Tente novamente para confirmar a mesma operação.'
    : localError || (command.error instanceof ApiError ? command.error.issues[0]?.message : '') || command.error?.message;

  useEffect(() => {
    if (!locked && (showReverse || (showSettle && today))) actionField.current?.focus();
  }, [locked, showReverse, showSettle, today]);

  useEffect(() => {
    if (!error || command.pending) return;
    if (command.uncertain) retry.current?.focus();
    else if (actionField.current) actionField.current.focus();
    else feedback.current?.focus();
  }, [command.pending, command.uncertain, error]);

  useEffect(() => {
    if (!locked && focusAfterAction.current) {
      focusAfterAction.current = false;
      close.current?.focus();
    }
  }, [locked]);

  function openAction(next?: Action) {
    setLocalError('');
    command.clearError();
    setEffective(undefined);
    setReason('');
    setAction(next);
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (command.uncertain) { void command.submit(); return; }
    if (locked) return;
    if (showSettle) {
      if (!isCivilDate(date) || date > today) { setLocalError('Informe uma data de baixa até hoje na empresa.'); return; }
      setLocalError('');
      void command.submit({ kind: 'settle', effectiveOn: date });
    } else if (showReverse && liveMovement) {
      const explanation = reason.trim();
      if (explanation.length < 3 || explanation.length > 100) { setLocalError('Informe um motivo de 3 a 100 caracteres.'); return; }
      setLocalError('');
      void command.submit({ kind: 'reverse', movementId: liveMovement.id, reason: explanation });
    }
  }

  const direction = payment?.type === 'EXPENSE' ? 'Despesa' : 'Receita';
  const status = payment?.isOverdue ? 'Vencida' : payment?.settlement === 'PAID' ? payment.type === 'EXPENSE' ? 'Paga' : 'Recebida' : 'Pendente';
  return <RegistrationDialog eyebrow="FINANCEIRO" title="Lançamento manual" panelClassName="finance-manual"
    initialFocus=".drawer__header button" dismissDisabled={locked} onClose={onClose}>
    {(requestClose) => <form onSubmit={submit} noValidate>
      <div className="drawer__body finance-manual__body">
        {detail.isPending ? <p role="status">Carregando parcela...</p>
          : detail.isError ? <p role="alert">Não foi possível carregar a parcela. <button type="button" onClick={() => void detail.refetch()}>Tentar novamente</button></p>
          : payment && <>
            <div className="finance-manual__detail-title">
              <div><h3>{payment.customerName}</h3><span>Parcela {payment.number}/{payment.installmentCount}</span></div>
              <span className={'finance-type finance-type--' + payment.type.toLowerCase()}>{direction}</span>
            </div>
            <dl className="finance-manual__details">
              <div><dt>Empresa</dt><dd>{payment.companyName}</dd></div>
              <div><dt>Valor da parcela</dt><dd>{currency(payment.amount)}</dd></div>
              <div><dt>Data de lançamento</dt><dd>{shortDate(payment.postedOn)}</dd></div>
              <div><dt>Vencimento</dt><dd>{shortDate(payment.dueOn)}</dd></div>
              <div><dt>Situação</dt><dd>{status}</dd></div>
              {payment.notes && <div className="finance-manual__notes"><dt>Observação</dt><dd>{payment.notes}</dd></div>}
            </dl>
            <section className="finance-manual__history" aria-labelledby={id + '-history'}>
              <h3 id={id + '-history'}>Histórico</h3>
              {!payment.movements.length ? <p>Nenhuma baixa registrada.</p> : <ol>{payment.movements.map((movement) => {
                const original = movement.reversesMovementId ? payment.movements.find((entry) => entry.id === movement.reversesMovementId) : undefined;
                const recorded = new Intl.DateTimeFormat('pt-BR', { dateStyle: 'short', timeStyle: 'short', timeZone: profile.data?.timezone }).format(new Date(movement.recordedAt));
                return <li key={movement.id}>
                  <strong>{movement.kind === 'REVERSAL' ? 'Estorno' : 'Baixa'} de {currency(movement.amount)}</strong>
                  <span>Data efetiva em {shortDate(movement.effectiveOn)} · Registrada em {recorded}</span>
                  {original && <span>Baixa original em {shortDate(original.effectiveOn)}</span>}
                  {movement.reason && <span>Motivo {movement.reason}</span>}
                </li>;
              })}</ol>}
            </section>
            {!action && !syncing && payment.settlement === 'PENDING' && canSettle &&
              <button type="button" className="button button--secondary" onClick={() => openAction('settle')}><ArrowDownToLine size={15} /> Baixar</button>}
            {!action && !syncing && liveMovement && canReverse &&
              <button type="button" className="button button--secondary" onClick={() => openAction('reverse')}><RotateCcw size={15} /> Estornar</button>}
            {showSettle && <section className="finance-manual__action" aria-label="Registrar baixa">
              {profile.isPending ? <p role="status">Carregando fuso da empresa...</p>
                : profile.isError ? <p role="alert">Não foi possível obter a data da empresa. <button type="button" onClick={() => void profile.refetch()}>Tentar novamente</button></p>
                : <label className="field">Data da baixa
                  <input ref={actionField} type="date" value={date} max={today} disabled={locked}
                    onChange={(event) => { setEffective(event.target.value); setLocalError(''); command.clearError(); }} />
                </label>}
            </section>}
            {showReverse && liveMovement && <section className="finance-manual__action" aria-label="Estornar baixa">
              <p>Baixa original de {currency(liveMovement.amount)} em {shortDate(liveMovement.effectiveOn)}.</p>
              <label className="field">Motivo do estorno
                <input ref={actionField} value={reason} disabled={locked} minLength={3} maxLength={100}
                  onChange={(event) => { setReason(event.target.value); setLocalError(''); command.clearError(); }} />
              </label>
            </section>}
          </>}
        {syncing && <p role="status">Atualizando parcela...</p>}
        {!!error && <p ref={feedback} role="alert" tabIndex={-1} className="finance-manual__error">{error}</p>}
      </div>
      <footer className="drawer__footer">
        <button ref={close} data-workspace-close type="button" className="button button--secondary" disabled={locked}
          onClick={action ? () => openAction() : requestClose}>{action ? 'Cancelar' : 'Fechar ficha'}</button>
        {(showSettle || showReverse || command.uncertain) && <button ref={retry} type="submit"
          className={showReverse ? 'button button--danger' : 'button button--primary'}
          disabled={command.pending || syncing || (showSettle && !today && !command.uncertain)}>
          {command.pending ? 'Registrando...' : command.uncertain ? 'Tentar novamente' : showReverse ? 'Confirmar estorno' : 'Confirmar baixa'}
        </button>}
      </footer>
    </form>}
  </RegistrationDialog>;
}
