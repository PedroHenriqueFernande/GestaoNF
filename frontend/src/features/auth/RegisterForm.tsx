import { useRef } from 'react';
import { useMutation } from '@tanstack/react-query';
import { zodResolver } from '@hookform/resolvers/zod';
import { ArrowRight } from 'lucide-react';
import { useForm } from 'react-hook-form';
import { z } from 'zod';
import { api, type SignupStarted } from '../../api/client';
import { applyServerIssues, serverIssuesFor } from './server-issues';

const registerSchema = z.object({
  name: z.string().trim().min(1, 'Informe seu nome.'),
  email: z.email('Informe um e-mail válido.'),
  password: z.string().min(12, 'A senha deve ter pelo menos 12 caracteres.').max(128, 'A senha deve ter no máximo 128 caracteres.'),
});
type RegisterValues = z.infer<typeof registerSchema>;
const FIELDS = ['name', 'email', 'password'] as const;

/** Spec Endurecimento E5.9: cadastro. Ao receber o 202, entrega o e-mail, o intervalo e o comprovante (C-E5.1); a senha fica neste formulário, que é desmontado. */
export function RegisterForm({ autoFocus, onCodeSent }: { autoFocus: boolean; onCodeSent: (email: string, started: SignupStarted) => void }) {
  const form = useForm<RegisterValues>({ resolver: zodResolver(registerSchema), defaultValues: { name: '', email: '', password: '' } });
  const { errors } = form.formState;
  const inFlight = useRef(false);
  const mutation = useMutation({
    gcTime: 0, // as variáveis levam a senha: não ficam no cache de mutações depois do uso
    mutationFn: (values: RegisterValues) => api.register(values.name, values.email, values.password),
    onSuccess: (result, values) => onCodeSent(values.email, result),
    onError: (error) => { applyServerIssues(error, form.setError, FIELDS); },
  });
  const submit = form.handleSubmit(async (values) => {
    if (inFlight.current) return;
    inFlight.current = true;
    try { await mutation.mutateAsync(values); } catch { /* exibido pelo estado da mutação */ } finally { inFlight.current = false; }
  });
  const generalError = mutation.isError && serverIssuesFor(mutation.error, FIELDS).length === 0 ? mutation.error.message : '';

  return <form onSubmit={(event) => { void submit(event); }} noValidate>
    <div className="field">
      <label htmlFor="register-name">Seu nome</label>
      <input id="register-name" autoComplete="name" placeholder="Nome completo" autoFocus={autoFocus} aria-invalid={Boolean(errors.name)} aria-describedby={errors.name ? 'register-name-error' : undefined} {...form.register('name')} />
      {errors.name && <small id="register-name-error" className="field-error">{errors.name.message}</small>}
    </div>
    <div className="field">
      <label htmlFor="register-email">E-mail</label>
      <input id="register-email" type="email" autoComplete="email" placeholder="voce@empresa.com.br" aria-invalid={Boolean(errors.email)} aria-describedby={errors.email ? 'register-email-error' : undefined} {...form.register('email')} />
      {errors.email && <small id="register-email-error" className="field-error">{errors.email.message}</small>}
    </div>
    <div className="field">
      <label htmlFor="register-password">Senha</label>
      <input id="register-password" type="password" autoComplete="new-password" placeholder="Mínimo de 12 caracteres" aria-invalid={Boolean(errors.password)} aria-describedby={errors.password ? 'register-password-error' : undefined} {...form.register('password')} />
      {errors.password && <small id="register-password-error" className="field-error">{errors.password.message}</small>}
    </div>
    {generalError && <div className="inline-error" role="alert">{generalError}</div>}
    <button className="button button--primary auth-submit" type="submit" disabled={mutation.isPending}>{mutation.isPending ? 'Aguarde...' : 'Criar conta'}<ArrowRight size={17} aria-hidden="true" /></button>
  </form>;
}
