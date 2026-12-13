import { useEffect, useRef, useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { useLocation, useParams } from 'react-router';
import {
  ApiError, publicApi, type FormAnswerInput, type FormFieldDef, type PublicFormDefinition, type PublicFormSubmission,
} from '../../../api/client';
import { fieldRequired, FormBrand, PublicFormView, type FormValues } from './PublicFormView';

const utmKeys = ['source', 'medium', 'campaign', 'content', 'term'] as const;
const notSent = 'Não foi possível enviar. Tente novamente.';
const unconfirmed = 'Não foi possível confirmar o envio. Tente novamente com as mesmas respostas.';
const inactiveMessage = 'Este formulário não está mais recebendo respostas.';
const unavailableMessage = 'Formulário indisponível no momento.';
const notices: Record<number, string> = {
  413: 'Respostas muito longas. Reduza o texto e tente novamente.',
  429: 'Muitas tentativas. Aguarde alguns minutos e tente novamente.',
};

function readUtm(search: string) {
  const params = new URLSearchParams(search);
  const utm: Record<string, string> = {};
  for (const key of utmKeys) {
    const value = params.get(`utm_${key}`)?.trim();
    if (value) utm[key] = value.slice(0, 200);
  }
  return utm;
}

function currentAnswer(field: FormFieldDef, value?: string | string[]): FormAnswerInput {
  if (!('system' in field) && field.kind === 'MULTI_SELECT') {
    const options = field.options ?? [];
    return Array.isArray(value) ? value.filter((id) => options.some((option) => option.id === id)) : null;
  }
  if (typeof value !== 'string') return null;
  if (!('system' in field) && field.kind === 'SELECT' && !field.options?.some(({ id }) => id === value)) return null;
  return value;
}

function missingAnswers(fields: FormFieldDef[], answers: Record<string, FormAnswerInput>, consent: boolean) {
  const problems: Record<string, string> = {};
  for (const field of fields) {
    const value = answers[field.id];
    if (fieldRequired(field) && (value == null || (typeof value === 'string' ? !value.trim() : !value.length))) {
      problems[field.id] = 'Preencha este campo.';
    }
  }
  if (!consent) problems.consent = 'Marque a caixa para enviar.';
  return problems;
}

function usePublicLogo(slug: string, available: boolean, version: number) {
  const [logo, setLogo] = useState<{ url: string; version: number } | null>(null);
  useEffect(() => {
    if (!available) return;
    const controller = new AbortController();
    let objectUrl: string | undefined;
    void publicApi.formLogo(slug, controller.signal).then((blob) => {
      if (controller.signal.aborted) return;
      objectUrl = URL.createObjectURL(blob);
      setLogo({ url: objectUrl, version });
    }).catch(() => {
      if (!controller.signal.aborted) setLogo(null);
    });
    return () => {
      controller.abort();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [available, slug, version]);
  const url = available && logo?.version === version ? logo.url : null;
  return { url, onError: () => { if (url) URL.revokeObjectURL(url); setLogo(null); } };
}

type ActiveForm = Extract<PublicFormDefinition, { status: 'ACTIVE' }>;
type Submission = { body: PublicFormSubmission; key: string; definition: ActiveForm };
type Refresh = { kind: 'refresh'; definition: ActiveForm; changed: boolean; message: string };
type Recovery = { kind: 'retry'; submission: Submission } | Refresh | { kind: 'conflict' };

function validRefresh(form: PublicFormDefinition | undefined, refresh: Refresh) {
  return form?.status === 'INACTIVE' || form?.status === 'UNAVAILABLE' || (form?.status === 'ACTIVE'
    && Number.isInteger(form.version) && form.version >= refresh.definition.version
    && (!refresh.changed || form.version > refresh.definition.version || form.consentVersion !== refresh.definition.consentVersion)
    && Array.isArray(form.fields) && typeof form.consentText === 'string'
    && typeof form.consentVersion === 'string' && /^[a-f0-9]{64}$/.test(form.consentVersion)
    && (form.privacyPolicyUrl === null || typeof form.privacyPolicyUrl === 'string'));
}

function AnonymousForm({ slug }: { slug: string }) {
  const { search } = useLocation();
  const view = useQuery({ queryKey: ['public-form', slug], queryFn: ({ signal }) => publicApi.form(slug, signal), retry: false, staleTime: Infinity });
  const [values, setValues] = useState<FormValues>({});
  const [acceptedConsent, setAcceptedConsent] = useState<string | null>(null);
  const [honeypot, setHoneypot] = useState('');
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [errorFocusToken, setErrorFocusToken] = useState(0);
  const [notice, setNotice] = useState<string | null>(null);
  const [recovery, setRecovery] = useState<Recovery | null>(null);
  const inFlight = useRef(false);
  const received = useRef(false);
  const form = recovery?.kind === 'refresh' ? recovery.definition : view.data;
  const consent = form?.status === 'ACTIVE' && acceptedConsent === form.consentVersion;
  const logo = usePublicLogo(slug, !view.isError && Boolean(form?.company.logoUrl), view.dataUpdatedAt);
  const title = form?.title ?? 'Formulário';
  useEffect(() => { document.title = title; }, [title]);

  function showErrors(problems: Record<string, string>) {
    setErrors(problems);
    setErrorFocusToken((previous) => previous + 1);
    setNotice('Confira os campos indicados.');
  }

  async function refreshDefinition(refresh: Refresh) {
    const refreshed = await view.refetch();
    const next = refreshed.data;
    if (refreshed.isSuccess && validRefresh(next, refresh)) {
      if (next?.status === 'ACTIVE') setAcceptedConsent((accepted) => accepted === next.consentVersion ? accepted : null);
      setRecovery(null);
      setNotice(refresh.message);
    } else if (refreshed.error instanceof ApiError && refreshed.error.code === 'FORM_NOT_FOUND') {
      setRecovery(null);
    } else {
      setNotice('Não foi possível carregar a versão atualizada do formulário. Tente novamente.');
    }
  }

  const submit = useMutation({
    mutationKey: ['public-form', slug, 'send'], retry: false,
    mutationFn: async ({ submission }: { submission: Submission; replay: boolean }) => {
      const response = await publicApi.submit(slug, submission.body, submission.key);
      if (response?.status !== 'RECEIVED') throw new Error(unconfirmed);
    },
    onSuccess: () => { received.current = true; setRecovery(null); },
    onError: async (error, { submission, replay }) => {
      const { definition } = submission;
      if (error instanceof ApiError && error.status === 409 && error.code === 'IDEMPOTENCY_CONFLICT') {
        setRecovery({ kind: 'conflict' });
        setNotice(error.message);
        return;
      }
      if (error instanceof ApiError && error.status === 400 && error.code === 'VALIDATION' && Array.isArray(error.issues)) {
        setRecovery(null);
        const fieldIds = new Set<string>(definition.fields.map(({ id }) => id));
        fieldIds.add('consent');
        const problems = Object.fromEntries(error.issues.map(({ path, message }) => [path.replace(/^answers\./, ''), message])
          .filter(([id]) => fieldIds.has(id)));
        if (Object.keys(problems).length) showErrors(problems); else setNotice(notSent);
        return;
      }
      if (error instanceof ApiError && (
        (error.status === 409 && (error.code === 'FORM_CHANGED' || error.code === 'FORM_INACTIVE' || error.code === 'FORM_UNAVAILABLE'))
        || (error.status === 404 && error.code === 'FORM_NOT_FOUND')
      )) {
        const refresh: Refresh = { kind: 'refresh', definition, changed: error.code === 'FORM_CHANGED', message: error.message };
        setRecovery(refresh);
        setNotice(refresh.message);
        await refreshDefinition(refresh);
        return;
      }
      if (!replay && error instanceof ApiError && (error.status === 413 || error.status === 429)) {
        setRecovery(null);
        setNotice(notices[error.status]);
        return;
      }
      setRecovery({ kind: 'retry', submission });
      setNotice(error instanceof ApiError && error.status === 429 ? notices[429] : unconfirmed);
    },
    onSettled: () => { inFlight.current = false; },
  });

  function startSubmission(submission: Submission, replay: boolean) {
    inFlight.current = true;
    setErrors({});
    setNotice(null);
    submit.mutate({ submission, replay });
  }

  function send(definition: ActiveForm) {
    if (inFlight.current || received.current || recovery) return;
    const answers = Object.fromEntries(definition.fields.map((field) => [field.id, currentAnswer(field, values[field.id])]));
    const problems = missingAnswers(definition.fields, answers, consent);
    if (Object.keys(problems).length) { showErrors(problems); return; }
    startSubmission({
      definition, key: crypto.randomUUID(),
      body: { formVersion: definition.version, consent: true, consentVersion: definition.consentVersion, answers, utm: readUtm(search), ...(honeypot ? { website: honeypot } : {}) },
    }, false);
  }

  function retry() {
    if (inFlight.current || view.isFetching || received.current) return;
    if (recovery?.kind === 'retry') startSubmission(recovery.submission, true);
    if (recovery?.kind === 'refresh') {
      inFlight.current = true;
      void refreshDefinition(recovery).finally(() => { inFlight.current = false; });
    }
  }

  function clearError(id: string) {
    setErrors((current) => {
      if (!current[id]) return current;
      const next = { ...current };
      delete next[id];
      return next;
    });
  }

  if (view.isPending) return <main className="public-form-page"><section className="public-form public-form--message" role="status">Carregando formulário…</section></main>;
  if ((view.isError && recovery?.kind !== 'refresh') || !form) {
    const missing = view.error instanceof ApiError && view.error.status === 404;
    return <main className="public-form-page"><section className="public-form public-form--message" role="alert">
      <h1>{missing ? 'Formulário não encontrado.' : 'Não foi possível carregar o formulário.'}</h1>
      {!missing && <button type="button" className="button button--secondary" disabled={view.isFetching} onClick={() => view.refetch()}>Tentar novamente</button>}
      <footer className="public-form__footer">Criado com GestãoNF</footer>
    </section></main>;
  }

  const company = { ...form.company, logoUrl: logo.url };
  if (submit.isSuccess && submit.variables) return <main className="public-form-page"><section className="public-form public-form--message" role="status">
    <FormBrand company={company} title={submit.variables.submission.definition.thankYouMessage} onLogoError={logo.onError} />
    <footer className="public-form__footer">Criado com GestãoNF</footer>
  </section></main>;
  if (form.status === 'INACTIVE' || form.status === 'UNAVAILABLE') return <main className="public-form-page"><section className="public-form public-form--message">
    <FormBrand company={company} title={form.title} onLogoError={logo.onError} />
    <p>{form.status === 'UNAVAILABLE' ? unavailableMessage : inactiveMessage}</p><footer className="public-form__footer">Criado com GestãoNF</footer>
  </section></main>;

  return <main className="public-form-page"><PublicFormView mode="live" {...form} company={company} onLogoError={logo.onError}
    values={values} onChange={(id, value) => { setValues((current) => ({ ...current, [id]: value })); clearError(id); }}
    consent={Boolean(consent)} onConsentChange={(value) => {
      setAcceptedConsent(value ? form.consentVersion : null);
      clearError('consent');
    }}
    errors={errors} errorFocusToken={errorFocusToken} honeypot={{ value: honeypot, onChange: setHoneypot }}
    locked={Boolean(recovery) || submit.isPending} submitting={submit.isPending}
    status={recovery?.kind === 'refresh' && view.isFetching ? 'Carregando formulário…' : submit.isPending ? 'Enviando…' : notice}
    onRetry={recovery?.kind === 'retry' || recovery?.kind === 'refresh' ? retry : undefined}
    retryDisabled={submit.isPending || view.isFetching} onSubmit={() => send(form)} /></main>;
}

export function PublicFormPage() {
  const { slug = '' } = useParams();
  return <AnonymousForm key={slug} slug={slug} />;
}
