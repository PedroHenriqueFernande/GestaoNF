import { useRef, useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import { zodResolver } from '@hookform/resolvers/zod';
import { ArrowRight } from 'lucide-react';
import { useForm } from 'react-hook-form';
import { z } from 'zod';
import { api } from '../../api/client';
import { applyServerIssues, serverIssuesFor } from './server-issues';

const forgotSchema = z.object({ email: z.email('Informe um e-mail válido.') });
type ForgotValues = z.infer<typeof forgotSchema>;
const FIELDS = ['email'] as const;

/** Spec Endurecimento E4.6: pedido de redefinição. A mensagem é a mesma exista ou não a conta. */
export function ForgotPasswordForm({ initialEmail, onBack }: { initialEmail: string; onBack: () => void }) {
  const form = useForm<ForgotValues>({ resolver: zodResolver(forgotSchema), defaultValues: { email: initialEmail } });
  const { errors } = form.formState;
  const [sent, setSent] = useState(false);
  const inFlight = useRef(false);
  const mutation = useMutation({
    mutationFn: (values: ForgotValues) => api.requestPasswordReset(values.email),
    onSuccess: () => setSent(true),
    onError: (error) => { applyServerIssues(error, form.setError, FIELDS); },
  });
  const submit = form.handleSubmit(async (values) => {
    if (inFlight.current) return;
    inFlight.current = true;
    setSent(false);
    try { await mutation.mutateAsync(values); } catch { /* exibido pelo estado da mutação */ } finally { inFlight.current = false; }
  });
  const generalError = mutation.isError && serverIssuesFor(mutation.error, FIELDS).length === 0 ? mutation.error.message : '';

  return <>
    <form onSubmit={(event) => { void submit(event); }} noValidate>
      <div className="field">
        <label htmlFor="forgot-email">E-mail</label>
        <input id="forgot-email" type="email" autoComplete="email" placeholder="voce@empresa.com.br" autoFocus aria-invalid={Boolean(errors.email)} aria-describedby={errors.email ? 'forgot-email-error' : undefined} {...form.register('email')} />
        {errors.email && <small id="forgot-email-error" className="field-error">{errors.email.message}</small>}
      </div>
      {generalError && <div className="inline-error" role="alert">{generalError}</div>}
      <div role="status" aria-live="polite">{sent && <p className="auth-notice">Se houver uma conta para este e-mail, enviamos um link válido por 30 minutos. Confira também a caixa de spam.</p>}</div>
      <button className="button button--primary auth-submit" type="submit" disabled={mutation.isPending}>{mutation.isPending ? 'Aguarde...' : 'Enviar link'}<ArrowRight size={17} aria-hidden="true" /></button>
    </form>
    <div className="auth-switch"><button type="button" className="auth-back" onClick={onBack}>Voltar para o login</button></div>
  </>;
}
