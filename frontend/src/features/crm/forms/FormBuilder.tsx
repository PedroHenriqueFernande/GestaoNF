import { useEffect, useId, useReducer, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { useBlocker } from 'react-router';
import { ArrowLeft, Copy, Eye, Lock, PenLine, Plus, Save } from 'lucide-react';
import { api, ApiError, type CrmForm, type FormFieldKind } from '../../../api/client';
import { confirmLeave, setLeaveGuard } from '../../../components/leave-guard';
import { FormFieldEditor } from './FormFieldEditor';
import { usePermissions } from '../../permissions/usePermissions';
import { PublicFormView, type FormValues } from './PublicFormView';
import {
  draftProblems, draftReducer, FIELD_KINDS, FIXED_FIELD_COUNT, initialDraft, KIND_LABELS, MAX_CUSTOM_FIELDS, privacyLink, toInput,
} from './form-builder-state';

const mobileQuery = '(max-width: 900px)';
const slugPattern = /^[a-z0-9][a-z0-9-]{1,58}[a-z0-9]$/;
const slugMessage = 'Use de 3 a 60 caracteres: letras minúsculas, números e hífen.';
const leaveMessage = 'Descartar as alterações deste formulário?';

function editorIdentity({ pathname, search }: { pathname: string; search: string }) {
  if (pathname.replace(/\/+$/, '').toLowerCase() !== '/formularios') return null;
  const params = new URLSearchParams(search);
  const id = params.get('editar');
  return id ? `edit:${id}` : params.get('novo') === '1' ? 'new' : null;
}

function useDebouncedValue(value: string) {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const timer = window.setTimeout(() => setDebounced(value), 300);
    return () => window.clearTimeout(timer);
  }, [value]);
  return debounced;
}

function useNarrowBuilder() {
  const [narrow, setNarrow] = useState(() => window.matchMedia(mobileQuery).matches);
  useEffect(() => {
    const media = window.matchMedia(mobileQuery);
    const changed = () => setNarrow(media.matches);
    media.addEventListener('change', changed);
    return () => media.removeEventListener('change', changed);
  }, []);
  return narrow;
}

/** Etapa do construtor: cartão numerado, no mesmo padrão das seções do editor de vendas. */
function BuilderStep({ number, title, hint, className, children }: {
  number: string; title: string; hint?: string; className?: string; children: ReactNode;
}) {
  const id = useId();
  return <section className={className ? `form-builder__step ${className}` : 'form-builder__step'} aria-labelledby={id}>
    <header className="form-builder__step-heading">
      <span className="form-builder__step-number" aria-hidden="true">{number}</span>
      <div><h2 id={id}>{title}</h2>{hint && <p>{hint}</p>}</div>
    </header>
    {children}
  </section>;
}

export function FormBuilder({ companyId, form, canSave, onSaved, onClose, onCopy }: {
  companyId: string; form?: CrmForm; canSave: boolean;
  onSaved: (saved: CrmForm, created: boolean) => void; onClose: () => void; onCopy: (slug: string) => void;
}) {
  const [draft, dispatch] = useReducer(draftReducer, form, initialDraft);
  const [baseline, setBaseline] = useState(() => ({ draft: JSON.stringify(initialDraft(form)), version: form?.version }));
  const [tab, setTab] = useState<'edit' | 'preview'>('edit');
  const narrow = useNarrowBuilder();
  const [previewValues, setPreviewValues] = useState<FormValues>({});
  const [previewConsent, setPreviewConsent] = useState(false);
  const [failedLogo, setFailedLogo] = useState<string | null>(null);
  const [choosingKind, setChoosingKind] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const dialogRef = useRef<HTMLDialogElement>(null);
  const saveKey = useRef<string | null>(null);
  const saving = useRef(false);
  const typeMenu = useId();
  const access = usePermissions(companyId);
  const context = useQuery({ queryKey: ['crm-form-preview', companyId], queryFn: () => api.crmFormPreviewContext(companyId), enabled: access.can('forms.access') });

  const source = form ? '' : (draft.slugTouched ? draft.slug : draft.name).trim();
  const debounced = useDebouncedValue(source);
  const suggestion = useQuery({
    queryKey: ['crm-form-slug', companyId, debounced], enabled: !form && canSave && Boolean(debounced),
    queryFn: ({ signal }) => api.crmFormSlugSuggestion(companyId, debounced, signal), staleTime: 5_000,
  });
  const activeSuggestion = source === debounced ? suggestion.data : undefined;
  const displayedSlug = form?.slug ?? (draft.slugTouched ? draft.slug : activeSuggestion?.suggestion ?? activeSuggestion?.slug ?? '');
  const slugIsInvalid = !form && draft.slugTouched && displayedSlug !== '' && !slugPattern.test(displayedSlug);
  const problems = draftProblems(draft);
  const dirty = JSON.stringify(draft) !== baseline.draft;
  const blocker = useBlocker(({ currentLocation, nextLocation, historyAction }) =>
    dirty && historyAction === 'POP' && editorIdentity(currentLocation) !== editorIdentity(nextLocation));

  useEffect(() => {
    if (!dirty) return;
    const release = setLeaveGuard(() => !saving.current && window.confirm(leaveMessage));
    const beforeUnload = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = ''; };
    window.addEventListener('beforeunload', beforeUnload);
    return () => { release(); window.removeEventListener('beforeunload', beforeUnload); };
  }, [dirty]);

  useEffect(() => {
    if (blocker.state !== 'blocked') return;
    if (confirmLeave()) blocker.proceed();
    else blocker.reset();
  }, [blocker]);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (confirming && !dialog.open) dialog.showModal();
    if (!confirming && dialog.open) dialog.close();
  }, [confirming]);

  const save = useMutation({
    mutationFn: () => {
      if (!canSave || !access.can('forms.access') || !access.can(form ? 'forms.edit' : 'forms.create')) throw new Error('O acesso a este formulário foi alterado.');
      const input = toInput(draft, displayedSlug, Boolean(form));
      if (form) return api.updateCrmForm(companyId, form.id, { ...input, expectedVersion: baseline.version ?? form.version });
      return api.createCrmForm(companyId, input, saveKey.current ??= crypto.randomUUID());
    },
    onSuccess: (saved) => {
      const next = initialDraft(saved);
      dispatch({ type: 'reset', draft: next });
      setBaseline({ draft: JSON.stringify(next), version: saved.version });
      saveKey.current = null;
      setConfirming(false);
      onSaved(saved, !form);
    },
    onError: () => setConfirming(false),
    onSettled: () => { saving.current = false; },
  });

  const allowSave = canSave && !save.isPending && Boolean(displayedSlug) && !slugIsInvalid && problems.length === 0;
  const conflict = save.error instanceof ApiError && save.error.code === 'SLUG_TAKEN' && typeof save.error.details?.suggestion === 'string'
    ? { suggestion: save.error.details.suggestion, reason: save.error.details.reason === 'RESERVED' ? 'RESERVED' : 'TAKEN' } as const
    : null;
  const live = draft.slugTouched && activeSuggestion && !activeSuggestion.available
    ? { suggestion: activeSuggestion.suggestion, reason: activeSuggestion.reason } : null;
  const notice = conflict ?? live;
  const alternate = notice?.suggestion ?? null;
  const atFieldLimit = draft.fields.length >= FIXED_FIELD_COUNT + MAX_CUSTOM_FIELDS;
  const fixedFields = draft.fields.slice(0, FIXED_FIELD_COUNT);
  const customFields = draft.fields.slice(FIXED_FIELD_COUNT);
  const locked = !canSave || save.isPending;
  const origin = `${window.location.origin}/f/`;
  const previewData = context.data;

  function persist() {
    if (saving.current || !allowSave) return;
    saving.current = true;
    save.mutate();
  }

  function requestSave(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!allowSave || saving.current) return;
    if (form) persist();
    else setConfirming(true);
  }

  function useSuggestion(slug: string) {
    dispatch({ type: 'slug', value: slug });
    save.reset();
    setConfirming(false);
  }

  function addField(kind: FormFieldKind) {
    dispatch({ type: 'add', kind, id: crypto.randomUUID(), optionId: crypto.randomUUID() });
    setChoosingKind(false);
  }

  return <div className="form-builder">
    <header className="form-builder__header">
      <h1 className="sr-only">{form ? 'Editar formulário' : 'Novo formulário'}</h1>
      <div className="form-builder__header-side">
        <button type="button" className="button button--secondary form-builder__header-start" data-workspace-close onClick={onClose} disabled={save.isPending}><ArrowLeft size={16} /> Voltar</button>
        {!narrow && <span className="form-builder__panel-label" aria-hidden="true"><PenLine size={16} /> Edição</span>}
      </div>
      <div className="form-builder__header-side">
        {!narrow && <span className="form-builder__panel-label" aria-hidden="true"><Eye size={16} /> Pré-visualização</span>}
        {form && <button type="button" className="button button--secondary form-builder__header-end" onClick={() => onCopy(form.slug)}><Copy size={16} /> Copiar link</button>}
      </div>
    </header>
    {narrow && <div className="client-status-tabs form-builder__tabs" role="group" aria-label="Painel do formulário">
      <button type="button" className={tab === 'edit' ? 'is-selected' : ''} aria-pressed={tab === 'edit'} onClick={() => setTab('edit')}>Editar</button>
      <button type="button" className={tab === 'preview' ? 'is-selected' : ''} aria-pressed={tab === 'preview'} onClick={() => setTab('preview')}>Visualizar</button>
    </div>}
    <div className="form-builder__panels">
      <section className="form-builder__editor" aria-label="Construtor" hidden={narrow && tab !== 'edit'}>
        <form className="form-builder__form" aria-label="Construtor do formulário" onSubmit={requestSave} noValidate>
          <BuilderStep number="01" title="Configurações" hint="Nome interno, link público e textos exibidos para quem preenche.">
            <fieldset className="form-builder__settings" disabled={locked}>
              <label className="field"><span>Nome do formulário</span><input value={draft.name} maxLength={200} required
                onChange={(event) => dispatch({ type: 'text', key: 'name', value: event.target.value })} /></label>
              <label className="field"><span>URL do formulário</span><span className={form ? 'form-builder__url form-builder__url--locked' : 'form-builder__url'}><span>{origin}</span>
                <span className="form-builder__url-input"><input value={displayedSlug} maxLength={60}
                  readOnly={Boolean(form)} aria-invalid={slugIsInvalid || undefined} onBlur={() => dispatch({ type: 'slugBlur' })} onChange={(event) => {
                    save.reset(); dispatch({ type: 'slug', value: event.target.value });
                  }} />{form && <Lock size={14} aria-hidden="true" />}</span></span></label>
              {form ? <small className="form-builder__hint">O link não pode ser alterado.</small> : <>
                {slugIsInvalid && <small className="public-form__error">{slugMessage}</small>}
                {alternate && <div className="form-builder__slug-suggestion" role="status"><span>{notice?.reason === 'RESERVED' ? 'Este link não está disponível.' : 'Este link já está em uso.'} Sugestão: <strong>/f/{alternate}</strong></span>
                  <button type="button" className="button button--secondary" onClick={() => useSuggestion(alternate)}>Usar sugestão</button></div>}
                {source && source === debounced && suggestion.isError && <div className="form-builder__slug-suggestion" role="alert">
                  <span>Não foi possível consultar o link.</span><button type="button" className="button button--secondary" onClick={() => suggestion.refetch()}>Tentar novamente</button>
                </div>}
              </>}
              <label className="field"><span>Título público</span><input value={draft.publicTitle} maxLength={200}
                onChange={(event) => dispatch({ type: 'text', key: 'publicTitle', value: event.target.value })} /></label>
              <label className="field"><span>Descrição</span><textarea value={draft.description} maxLength={1000} rows={3}
                onChange={(event) => dispatch({ type: 'text', key: 'description', value: event.target.value })} /></label>
              <label className="field"><span>Mensagem de agradecimento</span><textarea value={draft.thankYouMessage} maxLength={500} rows={2} placeholder={previewData?.defaultThankYouMessage}
                onChange={(event) => dispatch({ type: 'text', key: 'thankYouMessage', value: event.target.value })} /></label>
              <label className="field"><span>Link da política de privacidade</span><input type="url" value={draft.privacyPolicyUrl} maxLength={500} placeholder="https://"
                onChange={(event) => dispatch({ type: 'text', key: 'privacyPolicyUrl', value: event.target.value })} /></label>
            </fieldset>
          </BuilderStep>

          <BuilderStep number="02" title="Campos fixos" hint="Sempre presentes e obrigatórios: identificam o lead no CRM. Você pode ajustar apenas o título.">
            <div className="form-builder__fields form-builder__fields--fixed">
              {fixedFields.map((field, index) => <FormFieldEditor key={field.id} field={field} index={index} total={draft.fields.length}
                dispatch={dispatch} readOnly={locked} />)}
            </div>
          </BuilderStep>

          <BuilderStep number="03" title="Campos adicionais" hint={`Perguntas extras do seu formulário, até ${MAX_CUSTOM_FIELDS}.`}>
            {customFields.length > 0 ? <div className="form-builder__fields">
              {customFields.map((field, position) => <FormFieldEditor key={field.id} field={field} index={FIXED_FIELD_COUNT + position} total={draft.fields.length}
                dispatch={dispatch} readOnly={locked} />)}
            </div> : <p className="form-builder__empty">Nenhum campo adicional ainda. {canSave && 'Use “Adicionar campo” para perguntar o que precisar.'}</p>}
            {canSave && <div className="form-builder__add">
              <button type="button" className="button button--secondary" aria-expanded={choosingKind} aria-controls={typeMenu}
                disabled={atFieldLimit || save.isPending} onClick={() => setChoosingKind((current) => !current)}><Plus size={16} /> Adicionar campo</button>
              {atFieldLimit && <small>Limite de {MAX_CUSTOM_FIELDS} campos adicionais.</small>}
              <div id={typeMenu} className="form-builder__kinds" role="group" aria-label="Tipo do novo campo" hidden={!choosingKind}>
                {FIELD_KINDS.map((kind) => <button key={kind} type="button" className="button button--secondary" onClick={() => addField(kind)}>{KIND_LABELS[kind]}</button>)}
              </div>
            </div>}
          </BuilderStep>

          {canSave && <div className="form-builder__footer">
            <div aria-live="polite">{(dirty || form) && problems.length > 0 && <ul>{problems.map((problem, index) => <li key={`${index}-${problem}`}>{problem}</li>)}</ul>}</div>
            {save.error && !conflict && <div className="form-builder__save-error" role="alert"><strong>{save.error.message}</strong>
              {save.error instanceof ApiError && save.error.issues.length > 0 && <ul>{save.error.issues.map((issue, index) => <li key={`${issue.path}-${index}`}>{issue.message}</li>)}</ul>}
            </div>}
            <button type="submit" className="button button--primary" disabled={!allowSave}><Save size={16} /> {save.isPending ? 'Salvando…' : 'Salvar'}</button>
          </div>}
        </form>
      </section>

      <section className="form-builder__preview" aria-label="Pré-visualização" hidden={narrow && tab !== 'preview'}>
        {previewData ? <>
          <PublicFormView mode="preview" title={draft.publicTitle.trim() || previewData.company.tradeName} description={draft.description.trim() || null}
            fields={draft.fields} consentText={previewData.consentText} privacyPolicyUrl={privacyLink(draft.privacyPolicyUrl)}
            company={{ ...previewData.company, logoUrl: failedLogo === previewData.company.logoUrl ? null : previewData.company.logoUrl }}
            onLogoError={() => setFailedLogo(previewData.company.logoUrl)}
            values={previewValues} onChange={(id, value) => setPreviewValues((current) => ({ ...current, [id]: value }))}
            consent={previewConsent} onConsentChange={setPreviewConsent} />
          <div className="form-builder__thanks"><strong>Mensagem após o envio</strong><p>{draft.thankYouMessage.trim() || previewData.defaultThankYouMessage}</p></div>
        </> : context.isError ? <div className="empty-panel" role="alert">
          <p>Não foi possível carregar a pré-visualização.</p><button type="button" className="button button--secondary" onClick={() => context.refetch()}>Tentar novamente</button>
        </div> : <p role="status">Carregando pré-visualização…</p>}
      </section>
    </div>

    <dialog ref={dialogRef} className="confirm-card forms-dialog" aria-labelledby="form-publish-title" onCancel={(event) => {
      event.preventDefault(); if (!saving.current) setConfirming(false);
    }}>
      <h2 id="form-publish-title">Publicar formulário?</h2>
      <p>Depois de salvo, este link não poderá ser alterado.</p>
      <p className="forms-dialog__url">{origin}{displayedSlug}</p>
      <div className="confirm-card__actions">
        <button type="button" className="button button--secondary" disabled={save.isPending} data-workspace-close onClick={() => setConfirming(false)}>Cancelar</button>
        <button type="button" className="button button--primary" disabled={!allowSave} onClick={persist}>{save.isPending ? 'Publicando…' : 'Publicar'}</button>
      </div>
    </dialog>
  </div>;
}
