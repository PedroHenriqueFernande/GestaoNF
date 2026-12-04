import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { useQuery } from '@tanstack/react-query';
import { ChevronDown } from 'lucide-react';
import { api } from '../../api/client';
import './customer-lookup.css';

export type CustomerChoice = { id: string; name: string };
export const customerLookupKey = (companyId: string) => ['customer-lookup', companyId] as const;

export function CustomerLookup({ companyId, selected, onSelect, label, disabled, inputId, invalid }: {
  companyId: string;
  selected: CustomerChoice | null;
  onSelect: (customer: CustomerChoice | null) => void;
  label: string;
  disabled?: boolean;
  inputId: string;
  invalid?: boolean;
}) {
  const [text, setText] = useState('');
  const [term, setTerm] = useState('');
  const [open, setOpen] = useState(false);
  const [highlight, setHighlight] = useState<number | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const active = useRef<HTMLButtonElement>(null);
  const listId = inputId + '-options';
  const typed = selected ? '' : text.trim();
  const waiting = typed !== term;

  useEffect(() => {
    if (!open) return;
    const debounce = window.setTimeout(() => setTerm(typed), typed ? 250 : 0);
    return () => window.clearTimeout(debounce);
  }, [open, typed]);

  const query = useQuery({
    queryKey: [...customerLookupKey(companyId), term],
    queryFn: ({ signal }) => api.customers(companyId, { search: term, status: 'ACTIVE', page: 0, limit: 100 }, signal),
    enabled: !!companyId && open && !disabled && !waiting,
  });
  const options = waiting ? [] : query.data?.items ?? [];
  const activeItem = highlight === null ? null : options[highlight];
  const optionId = (id: string) => listId + '-' + id;
  useEffect(() => { active.current?.scrollIntoView({ block: 'nearest' }); }, [activeItem?.id]);

  function close() { setOpen(false); setHighlight(null); }
  function choose(customer: CustomerChoice) {
    setText('');
    onSelect({ id: customer.id, name: customer.name });
    input.current?.focus();
    // O foco de volta ao campo não reabre a lista após a escolha.
    close();
  }
  function keyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.key === 'Escape' && open) {
      event.preventDefault();
      event.stopPropagation();
      close();
    } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      setOpen(true);
      if (!options.length) return;
      const step = event.key === 'ArrowDown' ? 1 : -1;
      setHighlight((current) => ((current ?? (step === 1 ? -1 : 0)) + step + options.length) % options.length);
    } else if (event.key === 'Enter' && open) {
      event.preventDefault();
      const customer = options[highlight ?? 0];
      if (customer) choose(customer);
    }
  }

  return <div className="customer-lookup" onBlur={(event) => { if (!event.currentTarget.contains(event.relatedTarget)) close(); }}>
    <div className="customer-lookup__control">
      <input id={inputId} ref={input} role="combobox" aria-label={label} aria-invalid={invalid || undefined}
        aria-autocomplete="list" aria-expanded={open && !disabled} aria-controls={open && !disabled ? listId : undefined}
        aria-activedescendant={open && !disabled && activeItem ? optionId(activeItem.id) : undefined}
        autoComplete="off" placeholder="Buscar ou selecionar cliente" value={selected?.name ?? text}
        maxLength={100} disabled={disabled} onFocus={() => setOpen(true)} onKeyDown={keyDown}
        onChange={(event) => {
          setText(event.target.value);
          if (selected) onSelect(null);
          setOpen(true);
          setHighlight(null);
        }} />
      <button type="button" aria-label="Mostrar clientes" aria-expanded={open && !disabled} disabled={disabled}
        onClick={() => { input.current?.focus(); if (open) close(); else setOpen(true); }}><ChevronDown size={16} aria-hidden="true" /></button>
    </div>
    {open && !disabled && <div className="customer-lookup__results">
      <div id={listId} role="listbox" aria-label="Clientes cadastrados" className="customer-lookup__list"
        onPointerMove={() => { if (highlight !== null) setHighlight(null); }}>
        {options.map((customer, index) => <button key={customer.id} id={optionId(customer.id)}
          ref={index === highlight ? active : undefined} type="button" role="option" tabIndex={-1}
          aria-selected={customer.id === selected?.id} className={index === highlight ? 'is-highlighted' : undefined}
          onMouseDown={(event) => event.preventDefault()} onClick={() => choose(customer)}>
          <strong>{customer.name}</strong>
          {(customer.taxId || customer.phone) && <small>{[customer.taxId, customer.phone].filter(Boolean).join(' · ')}</small>}
        </button>)}
      </div>
      {waiting || query.isPending ? <p role="status">Carregando clientes...</p>
        : query.isError ? <p role="alert">Não foi possível carregar clientes. <button type="button" onClick={() => void query.refetch()}>Tentar novamente</button></p>
        : !options.length ? <p role="status">Nenhum cliente encontrado.</p>
        : (query.data?.total ?? 0) > options.length ? <p role="status">Digite para encontrar outros clientes.</p> : null}
    </div>}
  </div>;
}
