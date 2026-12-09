import { useEffect, useRef, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { zodResolver } from '@hookform/resolvers/zod';
import { KeyRound } from 'lucide-react';
import { useForm } from 'react-hook-form';
import { Link, useNavigate } from 'react-router';
import { z } from 'zod';
import { api, ApiError } from '../../api/client';
import { Brand } from '../../components/Brand';
import { applyServerIssues, serverIssuesFor } from './server-issues';
import './auth.css';

/** Mesmo formato do convite (`AcceptInvitationPage.tsx:10-13`): 32 bytes em base64url. */
function tokenFromFragment() {
  const token = new URLSearchParams(window.location.hash.slice(1)).get('token') ?? '';
  return /^[A-Za-z0-9_-]{43}$/.test(token) ? token : '';
}

/** Espelha `newPasswordSchema` do backend para orientar antes do envio; o servidor continua sendo a regra. */
const resetSchema = z.object({
  password: z.string().min(12, 'A senha deve ter pelo menos 12 caracteres.').max(128, 'A senha deve ter no máximo 128 caracteres.'),
  confirmation: z.string(),
}).refine((values) => values.password === values.confirmation, { path: ['confirmation'], message: 'As senhas precisam ser iguais.' });
type ResetValues = z.infer<typeof resetSchema>;
const FIELDS = ['password'] as const;

/** Spec Endurecimento E4.6: rota `/redefinir-senha`, fora do SessionGate. Não inicia sessão. */
export function ResetPasswordPage() {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [token] = useState(tokenFromFragment);
  const inFlight = useRef(false);
  const form = useForm<ResetValues>({ resolver: zodResolver(resetSchema), defaultValues: { password: '', confirmation: '' } });
  const { errors } = form.formState;
  const mutation = useMutation({
    gcTime: 0, // as variáveis levam a senha: não ficam no cache de mutações depois do uso
    mutationFn: (values: ResetValues) => api.confirmPasswordReset(token, values.password),
    // A redefinição encerrou todas as sessões; o ['me'] em cache, se houver, deixou de valer.
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['me'] }),
    onError: (error) => { applyServerIssues(error, form.setError, FIELDS); },
  });

  // A URL é um sistema externo: o token sai do fragmento e do histórico assim que é lido.
  useEffect(() => {
    document.title = 'GestãoNF · Redefinir senha';
    if (window.location.hash) window.history.replaceState(null, '', '/redefinir-senha');
  }, []);

  const submit = form.handleSubmit(async (values) => {
    if (inFlight.current) return;
    inFlight.current = true;
    try { await mutation.mutateAsync(values); } catch { /* exibido pelo estado da mutação */ } finally { inFlight.current = false; }
  });

  const invalidLink = mutation.error instanceof ApiError && mutation.error.status === 410;
  const newLinkRef = useRef<HTMLAnchorElement>(null);
  // Link inválido: o formulário some; o foco vai para a única ação possível (C-E4.5).
  useEffect(() => { if (invalidLink) newLinkRef.current?.focus(); }, [invalidLink]);
  const generalError = mutation.isError && !invalidLink && serverIssuesFor(mutation.error, FIELDS).length === 0 ? mutation.error.message : '';

  return <main className="auth-reset">
    <div className="auth-card">
      <div className="auth-reset__brand"><Brand /></div>
      <div className="auth-card__icon"><KeyRound size={22} aria-hidden="true" /></div>
      <p className="eyebrow">ACESSO AO SISTEMA</p>
      {!token ? <>
        <h1>Link incompleto</h1>
        <p className="auth-card__hint">Abra o link completo recebido no e-mail. Se ele não funcionar, peça um novo na tela de acesso, em "Esqueci minha senha".</p>
        <Link className="button button--secondary" to="/">Ir para a tela de acesso</Link>
      </> : mutation.isSuccess ? <>
        <h1>Criar nova senha</h1>
        <div role="status"><p className="auth-notice">Senha alterada. Entre com a nova senha.</p></div>
        <button type="button" className="button button--primary auth-submit" autoFocus onClick={() => navigate('/', { replace: true })}>Ir para o login</button>
      </> : invalidLink ? <>
        <h1>Criar nova senha</h1>
        <div className="inline-error" role="alert">{mutation.error?.message}</div>
        <Link ref={newLinkRef} className="button button--secondary" to="/" state={{ authMode: 'forgot' }}>Pedir um novo link</Link>
      </> : <>
        <h1>Criar nova senha</h1>
        <p className="auth-card__hint">Escolha uma senha com 12 a 128 caracteres. Depois, entre com ela.</p>
        <form onSubmit={(event) => { void submit(event); }} noValidate>
          <div className="field">
            <label htmlFor="reset-password">Nova senha</label>
            <input id="reset-password" type="password" autoComplete="new-password" aria-invalid={Boolean(errors.password)} aria-describedby={errors.password ? 'reset-password-error' : undefined} {...form.register('password')} />
            {errors.password && <small id="reset-password-error" className="field-error">{errors.password.message}</small>}
          </div>
          <div className="field">
            <label htmlFor="reset-confirmation">Confirmar nova senha</label>
            <input id="reset-confirmation" type="password" autoComplete="new-password" aria-invalid={Boolean(errors.confirmation)} aria-describedby={errors.confirmation ? 'reset-confirmation-error' : undefined} {...form.register('confirmation')} />
            {errors.confirmation && <small id="reset-confirmation-error" className="field-error">{errors.confirmation.message}</small>}
          </div>
          {generalError && <div className="inline-error" role="alert">{generalError}</div>}
          <button className="button button--primary auth-submit" type="submit" disabled={mutation.isPending}>{mutation.isPending ? 'Salvando...' : 'Salvar nova senha'}</button>
        </form>
      </>}
    </div>
  </main>;
}
