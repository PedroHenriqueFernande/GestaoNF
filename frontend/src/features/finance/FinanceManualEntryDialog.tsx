import { useEffect, useId, useImperativeHandle, useRef, useState, type FormEvent, type Ref } from 'react';
import { useQuery } from '@tanstack/react-query';
import { CircleHelp, Save } from 'lucide-react';
import { buildManualSchedule } from '../../../../shared/finance/manual-schedule.ts';
import { api, ApiError, type Company } from '../../api/client';
import type { ManualEntryInput, ManualEntryResult, ManualEntryType } from '../../api/finance-manual.types';
import { RegistrationDialog } from '../../components/RegistrationDialog';
import { CustomerLookup, type CustomerChoice } from '../customers/CustomerLookup';
import '../../components/switch.css';
import '../customers/customer-form.css';
import { companyToday, currency, isCivilDate, normalizeMoney } from './finance-utils';
import { useFinanceCommand } from './useFinanceCommand';
import './finance-manual.css';

type Issue = { field: string; message: string };
type Intent = { companyId: string; entry: ManualEntryInput };

export function canCreateManualEntry(company: Company) {
  return company.permissions.includes('finance.manual_create') && company.permissions.includes('finance.access') && company.permissions.includes('customers.access');
}

type SettlementHelp = { dismissIfVisible: () => boolean };

function SettlementControl({ multiple, checked, disabled, onChange, ref }: {
  multiple: boolean; checked: boolean; disabled: boolean; onChange: (value: boolean) => void;
  ref: Ref<SettlementHelp>;
}) {
  const id = useId();
  const touch = useRef(false);
  const tooltip = useRef<HTMLSpanElement>(null);
  const [visible, setVisible] = useState(false);
  const [dismissed, setDismissed] = useState(false);
  useImperativeHandle(ref, () => ({
    dismissIfVisible() {
      if (!tooltip.current?.getClientRects().length) return false;
      setVisible(false);
      setDismissed(true);
      return true;
    },
  }), []);
  return <div className="finance-manual__settle-control" data-tooltip-dismissed={dismissed || undefined}
    onPointerLeave={() => setDismissed(false)}>
    <label className="customer-form__supplier-switch"><input type="checkbox" role="switch" className="switch" checked={checked} disabled={disabled}
      onChange={(event) => onChange(event.target.checked)} /><span>Baixar agora</span></label>
    {multiple && <div className="finance-manual__help" data-tooltip-open={visible || undefined}>
      <button type="button" aria-label="Como baixar parcelas" aria-describedby={id}
        onPointerDown={(event) => { touch.current = event.pointerType === 'touch'; }}
        onFocus={() => { if (!touch.current) setVisible(true); }}
        onBlur={() => { touch.current = false; setVisible(false); }}
        onClick={() => { setDismissed(false); setVisible((current) => touch.current ? !current : true); }}>
        <CircleHelp size={16} aria-hidden="true" />
      </button>
      <span ref={tooltip} id={id} role="tooltip">Baixe as parcelas desejadas pela lista do Financeiro.</span>
    </div>}
  </div>;
}

export function FinanceManualEntryDialog({ companies, initialCompanyId, onDestinationChange, onClose, onCreated }: {
  companies: readonly Company[];
  initialCompanyId: string;
  onDestinationChange: (companyId: string) => void;
  onClose: () => void;
  onCreated: (companyId: string, installmentId: string) => void;
}) {
  const id = useId();
  const fieldId = (field: string) => id + '-' + field;
  const formRef = useRef<HTMLFormElement>(null);
  const settlementHelp = useRef<SettlementHelp>(null);
  const errorRef = useRef<HTMLParagraphElement>(null);
  const [companyId, setCompanyId] = useState(initialCompanyId);
  const [customer, setCustomer] = useState<CustomerChoice | null>(null);
  const [type, setType] = useState<ManualEntryType | ''>('');
  const [total, setTotal] = useState('');
  const [quantity, setQuantity] = useState('1');
  const [dates, setDates] = useState<{ postedOn?: string; firstDueOn?: string; settledOn?: string }>({});
  const [notes, setNotes] = useState('');
  const [settleNow, setSettleNow] = useState(false);
  const [issue, setIssue] = useState<Issue | null>(null);
  const [completed, setCompleted] = useState<{ companyId: string; result: ManualEntryResult } | null>(null);
  const company = companies.find((item) => item.id === companyId && canCreateManualEntry(item));
  const validCompany = !!company;
  const profile = useQuery({ queryKey: ['company', companyId], queryFn: () => api.company(companyId), enabled: validCompany });
  const command = useFinanceCommand<Intent, ManualEntryResult>(
    ({ companyId: target, entry }, key) => {
      if (!companies.some(company => company.id === target && canCreateManualEntry(company))) throw new ApiError(403, 'A empresa selecionada está indisponível para este lançamento.');
      return api.createManualEntry(target, entry, key);
    },
    (result, input) => setCompleted({ result, companyId: input.companyId }),
  );
  const today = validCompany && profile.data ? companyToday(profile.data.timezone) : '';
  const postedOn = dates.postedOn ?? today;
  const firstDueOn = dates.firstDueOn ?? today;
  const settledOn = dates.settledOn ?? today;
  const installmentCount = Number(quantity);
  const multiple = installmentCount > 1;
  const canSettle = !!company?.permissions.includes('finance.manual_settle');
  const locked = command.pending || command.uncertain || !!completed;
  const amount = normalizeMoney(total);
  const schedule = amount && firstDueOn ? buildManualSchedule(amount, installmentCount, firstDueOn) : null;
  const serverIssue = command.error instanceof ApiError ? command.error.issues[0] : undefined;
  const error = command.uncertain
    ? 'O resultado do envio está pendente. Tente novamente para confirmar a mesma operação.'
    : issue?.message || serverIssue?.message || command.error?.message;
  const errorField = issue?.field ?? serverIssue?.path;

  useEffect(() => {
    if (!error || command.pending) return;
    const field = errorField ? document.getElementById(id + '-' + errorField) : null;
    if (field) field.focus();
    else if (command.uncertain) formRef.current?.querySelector<HTMLButtonElement>('button[type="submit"]')?.focus();
    else errorRef.current?.focus();
  }, [command.pending, command.uncertain, error, errorField, id, issue]);

  function changeCompany(next: string) {
    setCompanyId(next);
    onDestinationChange(next);
    setCustomer(null);
    setDates({});
    setSettleNow(false);
    setIssue(null);
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (command.uncertain) { void command.submit(); return; }
    if (locked) return;
    const invalid = (field: string, message: string) => setIssue({ field, message });
    if (!company || !profile.data) return invalid('companyId', 'Selecione uma empresa com o cadastro disponível.');
    if (!type) return invalid('type', 'Selecione o tipo de lançamento.');
    if (!customer) return invalid('customerId', 'Selecione um cliente ou recebedor.');
    if (!amount) return invalid('totalAmount', 'Informe um valor em reais com até duas casas decimais.');
    if (!isCivilDate(postedOn)) return invalid('postedOn', 'Informe a data de lançamento.');
    if (!isCivilDate(firstDueOn)) return invalid('firstDueOn', 'Informe o vencimento.');
    if (schedule && !schedule.ok) return invalid(schedule.field, schedule.message);
    const hasSettlement = canSettle && settleNow && installmentCount === 1;
    if (hasSettlement && (!isCivilDate(settledOn) || settledOn > today)) return invalid('settledOn', 'Informe uma data de baixa até hoje na empresa.');
    setIssue(null);
    void command.submit({ companyId, entry: {
      type, customerId: customer.id, totalAmount: amount, installmentCount, postedOn, firstDueOn, notes: notes.trim(),
      ...(hasSettlement ? { settledOn } : {}),
    } });
  }

  return <RegistrationDialog eyebrow="FINANCEIRO" title="Lançar valor" panelClassName="finance-manual"
    initialFocus={'[id="' + fieldId('companyId') + '"]'} dismissDisabled={locked} closeOnSuccess={!!completed}
    onEscape={() => settlementHelp.current?.dismissIfVisible() ?? false}
    onClose={() => {
      const first = completed?.result.installmentIds[0];
      if (first && completed) onCreated(completed.companyId, first);
      else onClose();
    }}>
    {(requestClose) => <form ref={formRef} onSubmit={submit} noValidate>
      <div className="drawer__body finance-manual__body">
        <fieldset className="finance-manual__fields" disabled={locked} onChange={() => { if (issue) setIssue(null); command.clearError(); }}>
          <label className="field">Empresa
            <select id={fieldId('companyId')} value={validCompany ? companyId : ''} onChange={(event) => changeCompany(event.target.value)}>
              <option value="">Selecione uma empresa</option>
              {companies.map((item) => <option key={item.id} value={item.id}>{item.tradeName}</option>)}
            </select>
          </label>
          {companyId && !validCompany && <p role="alert" className="finance-manual__message">A empresa selecionada está indisponível para este lançamento. Selecione outro destino ou feche a operação. Os dados preenchidos foram preservados.</p>}
          {profile.isFetching && !profile.data && <p role="status" className="finance-manual__message">Carregando dados da empresa...</p>}
          {profile.isError && <p role="alert" className="finance-manual__message">Não foi possível carregar a empresa. <button type="button" onClick={() => void profile.refetch()}>Tentar novamente</button></p>}
          <label className="field">Tipo
            <select id={fieldId('type')} value={type} onChange={(event) => setType(event.target.value === 'REVENUE' || event.target.value === 'EXPENSE' ? event.target.value : '')}>
              <option value="">Selecione</option><option value="REVENUE">Receita</option><option value="EXPENSE">Despesa</option>
            </select>
          </label>
          <div className="finance-manual__customer">
            <label htmlFor={fieldId('customerId')}>Cliente/Recebedor</label>
            <CustomerLookup key={companyId} companyId={companyId} selected={customer} onSelect={(choice) => { setCustomer(choice); if (issue) setIssue(null); command.clearError(); }}
              label="Cliente/Recebedor" inputId={fieldId('customerId')} disabled={locked || !validCompany} invalid={errorField === 'customerId'} />
          </div>
          <div className="finance-manual__pair">
            <label className="field">Valor total
              <input id={fieldId('totalAmount')} inputMode="decimal" value={total} placeholder="0,00" aria-invalid={errorField === 'totalAmount' || undefined}
                onChange={(event) => setTotal(event.target.value)} onBlur={() => { if (amount) setTotal(currency(amount).replace(/^R\$\s*/, '')); }} />
            </label>
            <label className="field">Parcelas
              <input id={fieldId('installmentCount')} type="number" inputMode="numeric" min={1} max={100} step={1} value={quantity}
                onChange={(event) => {
                  setQuantity(event.target.value);
                  if (Number(event.target.value) !== 1) { setSettleNow(false); setDates((current) => ({ ...current, settledOn: undefined })); }
                }} />
            </label>
          </div>
          <div className="finance-manual__pair">
            <label className="field">Data de lançamento
              <input id={fieldId('postedOn')} type="date" value={postedOn} disabled={!profile.data}
                onChange={(event) => setDates({ ...dates, postedOn: event.target.value })} />
            </label>
            <label className="field">Vencimento
              <input id={fieldId('firstDueOn')} type="date" value={firstDueOn} disabled={!profile.data}
                onChange={(event) => setDates({ ...dates, firstDueOn: event.target.value })} />
            </label>
          </div>
          <div className="finance-manual__settlement-row">
            <SettlementControl ref={settlementHelp} key={companyId + String(multiple)} multiple={multiple} checked={settleNow && canSettle && installmentCount === 1}
              disabled={!canSettle || installmentCount !== 1 || !profile.data || !validCompany} onChange={(checked) => {
                setSettleNow(checked);
                setDates({ ...dates, settledOn: undefined });
              }} />
            {settleNow && canSettle && installmentCount === 1 && <label className="field">Data da baixa
              <input id={fieldId('settledOn')} type="date" max={today} value={settledOn}
                onChange={(event) => setDates({ ...dates, settledOn: event.target.value })} />
            </label>}
          </div>
          <label className="field">Observação
            <textarea id={fieldId('notes')} rows={3} maxLength={2000} value={notes} onChange={(event) => setNotes(event.target.value)} />
          </label>
        </fieldset>
        {command.pending && <p className="finance-manual__message" role="status">Salvando lançamento...</p>}
        {!!error && <p ref={errorRef} tabIndex={-1} className="finance-manual__error" role="alert">{error}</p>}
      </div>
      <footer className="drawer__footer">
        <button type="button" className="button button--secondary" disabled={locked} data-workspace-close onClick={requestClose}>Cancelar</button>
        <button type="submit" className="button button--primary" disabled={command.pending || !!completed || !validCompany || (!profile.data && !command.uncertain)}>
          <Save size={16} aria-hidden="true" /> {command.pending ? 'Salvando...' : command.uncertain ? 'Tentar novamente' : 'Salvar lançamento'}
        </button>
      </footer>
    </form>}
  </RegistrationDialog>;
}
