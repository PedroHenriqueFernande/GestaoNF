import { useEffect, useId, useRef, type FormEvent } from 'react';
import type { FormFieldDef, FormPreviewContext } from '../../../api/client';
import './forms.css';

export type FormValues = Record<string, string | string[]>;
type FormCompany = FormPreviewContext['company'];
type Props = {
  mode: 'preview' | 'live'; title: string; description: string | null; fields: FormFieldDef[];
  consentText: string; privacyPolicyUrl: string | null; company: FormCompany; onLogoError?: () => void;
  values: FormValues; onChange: (id: string, value: string | string[]) => void;
  consent: boolean; onConsentChange: (value: boolean) => void;
  errors?: Record<string, string>; errorFocusToken?: number;
  honeypot?: { value: string; onChange: (value: string) => void };
  locked?: boolean; submitting?: boolean; onSubmit?: () => void; status?: string | null;
  onRetry?: () => void; retryDisabled?: boolean;
};

const noErrors: Record<string, string> = {};
const autocomplete: Record<string, string> = { name: 'name', phone: 'tel', email: 'email' };

export const fieldRequired = (field: FormFieldDef) => 'system' in field || field.required;

export function FormBrand({ company, title, headingId, description, preview, onLogoError }: {
  company: FormCompany; title: string; headingId?: string; description?: string | null; preview?: boolean; onLogoError?: () => void;
}) {
  const Heading = preview ? 'h2' : 'h1';
  return <header className="public-form__header">
    {company.logoUrl
      ? <img className="public-form__logo" src={company.logoUrl} alt={company.tradeName} width={64} height={64} referrerPolicy="no-referrer" onError={onLogoError} />
      : title !== company.tradeName && <strong className="public-form__company">{company.tradeName}</strong>}
    <Heading id={headingId}>{title}</Heading>
    {description && <p className="public-form__description">{description}</p>}
  </header>;
}

function FormField({ field, id, value, onChange, error, locked }: {
  field: FormFieldDef; id: string; value?: string | string[]; onChange: Props['onChange']; error?: string; locked?: boolean;
}) {
  const system = 'system' in field;
  const kind = system ? field.id : field.kind;
  const required = fieldRequired(field);
  const description = error ? `${id}-error` : undefined;
  const described = { 'aria-describedby': description, 'aria-invalid': Boolean(error) || undefined };
  const extras = <>
    {error && <span id={`${id}-error`} className="public-form__error">{error}</span>}
  </>;
  const mark = required && <span aria-hidden="true"> *</span>;
  if (!system && kind === 'MULTI_SELECT') {
    const chosen = Array.isArray(value) ? value : [];
    return <fieldset className="public-form__field" disabled={locked} {...described}>
      <legend>{field.label}{mark}{required && <span className="sr-only"> (Obrigatório)</span>}</legend>
      {field.options?.map((option, index) => <label key={option.id} className="public-form__check">
        <input id={index === 0 ? id : undefined} type="checkbox" checked={chosen.includes(option.id)} {...described}
          onChange={(event) => onChange(field.id, event.target.checked ? [...chosen, option.id] : chosen.filter((item) => item !== option.id))} />
        <span>{option.label}</span>
      </label>)}
      {extras}
    </fieldset>;
  }

  const common = { id, required, disabled: locked, value: typeof value === 'string' ? value : '', ...described };
  return <div className="public-form__field">
    <label htmlFor={id}>{field.label}{mark}</label>
    {kind === 'LONG_TEXT' ? <textarea {...common} rows={4} maxLength={3000} onChange={(event) => onChange(field.id, event.target.value)} />
      : !system && kind === 'SELECT' ? <select {...common} onChange={(event) => onChange(field.id, event.target.value)}>
        <option value="">Selecione</option>
        {field.options?.map((option) => <option key={option.id} value={option.id}>{option.label}</option>)}
      </select>
      : <input {...common} onChange={(event) => onChange(field.id, event.target.value)}
        type={kind === 'email' || kind === 'EMAIL' ? 'email' : kind === 'phone' || kind === 'PHONE' ? 'tel' : kind === 'DATE' ? 'date' : 'text'}
        inputMode={kind === 'NUMBER' ? 'decimal' : undefined} autoComplete={autocomplete[kind]}
        maxLength={kind === 'name' ? 200 : kind === 'SHORT_TEXT' ? 300 : kind === 'phone' || kind === 'PHONE' ? 64 : undefined} />}
    {extras}
  </div>;
}

export function PublicFormView({ errors = noErrors, ...props }: Props) {
  const prefix = useId();
  const lastFocused = useRef(0);
  const { fields, errorFocusToken, mode, onSubmit, honeypot } = props;
  useEffect(() => {
    if (!errorFocusToken || lastFocused.current === errorFocusToken) return;
    lastFocused.current = errorFocusToken;
    const firstError = [...fields.map(({ id }) => id), 'consent'].find((id) => errors[id]);
    if (firstError) document.getElementById(`${prefix}-${firstError}`)?.focus();
  }, [errorFocusToken, errors, fields, prefix]);

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (mode === 'live' && !props.locked) onSubmit?.();
  }

  return <form className="public-form" onSubmit={submit} aria-labelledby={`${prefix}-title`} aria-busy={props.submitting || undefined} noValidate>
    <FormBrand company={props.company} title={props.title} headingId={`${prefix}-title`} description={props.description}
      preview={mode === 'preview'} onLogoError={props.onLogoError} />
    {fields.map((field) => <FormField key={field.id} field={field} id={`${prefix}-${field.id}`}
      value={props.values[field.id]} onChange={props.onChange} error={errors[field.id]} locked={props.locked} />)}
    {honeypot && <div className="public-form__trap" aria-hidden="true">
      <label>Website<input name="website" tabIndex={-1} autoComplete="off" disabled={props.locked} value={honeypot.value} onChange={(event) => honeypot.onChange(event.target.value)} /></label>
    </div>}
    <div className="public-form__field public-form__consent">
      <label className="public-form__check" htmlFor={`${prefix}-consent`}>
        <input id={`${prefix}-consent`} type="checkbox" required disabled={props.locked} checked={props.consent} onChange={(event) => props.onConsentChange(event.target.checked)}
          aria-invalid={Boolean(errors.consent) || undefined} aria-describedby={errors.consent ? `${prefix}-consent-error` : undefined} />
        <span>{props.consentText}</span>
      </label>
      {props.privacyPolicyUrl && <a href={props.privacyPolicyUrl} target="_blank" rel="noopener noreferrer">Política de privacidade</a>}
      {errors.consent && <span id={`${prefix}-consent-error`} className="public-form__error">{errors.consent}</span>}
    </div>
    <p className="public-form__status" aria-live="polite">{props.status ?? ''}</p>
    {props.onRetry
      ? <button type="button" className="button button--primary" disabled={props.retryDisabled} onClick={props.onRetry}>Tentar novamente</button>
      : <button type="submit" className="button button--primary" disabled={mode === 'preview' || props.locked}>
        {mode === 'preview' ? 'Enviar (pré-visualização)' : props.submitting ? 'Enviando…' : 'Enviar'}
      </button>}
    <footer className="public-form__footer">Criado com GestãoNF</footer>
  </form>;
}
