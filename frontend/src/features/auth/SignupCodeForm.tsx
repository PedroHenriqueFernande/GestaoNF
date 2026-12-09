import { useEffect, useRef, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { zodResolver } from '@hookform/resolvers/zod';
import { ArrowRight } from 'lucide-react';
import { useForm } from 'react-hook-form';
import { z } from 'zod';
import { api, ApiError } from '../../api/client';
import { applyServerIssues } from './server-issues';

const codeSchema = z.object({ code: z.string().regex(/^\d{6}$/, 'Informe os 6 dígitos do código.') });
type CodeValues = z.infer<typeof codeSchema>;
const FIELDS = ['code'] as const;

/** "m:ss" do tempo que falta para liberar o reenvio. */
const countdown = (seconds: number) => `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;

type Props = { email: string; resendAfterSeconds: number; signupTicket: string; onUseAnotherEmail: () => void; onGoToLogin: () => void };

/** Spec Endurecimento E5.9: confirma o código de 6 dígitos; em sucesso, a sessão já vem nos cookies. */
export function SignupCodeForm({ email, resendAfterSeconds, signupTicket, onUseAnotherEmail, onGoToLogin }: Props) {
  const queryClient = useQueryClient();
  const form = useForm<CodeValues>({ resolver: zodResolver(codeSchema), defaultValues: { code: '' } });
  const { errors } = form.formState;
  const { setFocus } = form;
  const [resendAt, setResendAt] = useState(() => Date.now() + resendAfterSeconds * 1000);
  const [now, setNow] = useState(() => Date.now());
  const [resent, setResent] = useState(false);
  const inFlight = useRef(false);
  const waiting = now < resendAt;
  const remaining = Math.ceil((resendAt - now) / 1000);

  // Foco no campo do código ao montar, pela ref registrada no react-hook-form.
  useEffect(() => { setFocus('code'); }, [setFocus]);
  // Relógio da contagem regressiva: só existe enquanto o reenvio está bloqueado.
  useEffect(() => {
    if (!waiting) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [waiting]);

  const verify = useMutation({
    mutationFn: (values: CodeValues) => api.verifySignup(email, values.code, signupTicket),
    onSuccess: async () => {
      for (const key of ['companies', 'company', 'customers', 'services', 'sales', 'sale']) queryClient.removeQueries({ queryKey: [key] });
      await queryClient.invalidateQueries({ queryKey: ['me'] });
    },
    onError: (error) => {
      if (applyServerIssues(error, form.setError, FIELDS)) return;
      form.setError('code', { message: error.message }, { shouldFocus: true });
    },
  });
  const resend = useMutation({
    mutationFn: () => api.resendSignupCode(email),
    onSuccess: (result) => {
      const at = Date.now();
      setNow(at);
      setResendAt(at + result.resendAfterSeconds * 1000);
      setResent(true);
      form.clearErrors('code');
    },
  });

  const submit = form.handleSubmit(async (values) => {
    if (inFlight.current) return;
    inFlight.current = true;
    try { await verify.mutateAsync(values); } catch { /* exibido no campo */ } finally { inFlight.current = false; }
  });
  const accountExists = verify.error instanceof ApiError && verify.error.code === 'ACCOUNT_ALREADY_EXISTS';

  return <>
    <form onSubmit={(event) => { void submit(event); }} noValidate>
      <div className="field">
        <label htmlFor="signup-code">Código de verificação</label>
        <input id="signup-code" className="auth-code" inputMode="numeric" autoComplete="one-time-code" pattern="\d{6}" maxLength={6} aria-invalid={Boolean(errors.code)} aria-describedby={errors.code ? 'signup-code-error' : undefined} {...form.register('code')} />
        {errors.code && <small id="signup-code-error" className="field-error">{errors.code.message}</small>}
      </div>
      {accountExists && <div className="auth-forgot"><button type="button" onClick={onGoToLogin}>Ir para o login</button></div>}
      <button className="button button--primary auth-submit" type="submit" disabled={verify.isPending}>{verify.isPending ? 'Aguarde...' : 'Confirmar e entrar'}<ArrowRight size={17} aria-hidden="true" /></button>
    </form>
    <div className="auth-code-actions">
      <button type="button" className="auth-back" disabled={waiting || resend.isPending} onClick={() => { setResent(false); resend.mutate(); }}>
        {waiting ? `Reenviar em ${countdown(remaining)}` : 'Reenviar código'}
      </button>
      <button type="button" className="auth-back" onClick={onUseAnotherEmail}>Usar outro e-mail</button>
    </div>
    <div role="status" aria-live="polite">{resent && <p className="auth-notice">Enviamos um novo código.</p>}</div>
    {resend.isError && <div className="inline-error" role="alert">{resend.error.message}</div>}
  </>;
}
