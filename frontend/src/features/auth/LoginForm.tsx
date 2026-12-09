import { useMutation, useQueryClient } from '@tanstack/react-query';
import { zodResolver } from '@hookform/resolvers/zod';
import { ArrowRight } from 'lucide-react';
import { useForm } from 'react-hook-form';
import { z } from 'zod';
import { api, ApiError } from '../../api/client';

const loginSchema = z.object({
  email: z.email('Informe um e-mail válido.'),
  password: z.string().min(1, 'Informe sua senha.'),
});
type LoginValues = z.infer<typeof loginSchema>;

/** Login (extraído de AuthScreen na E4). "Esqueci minha senha" leva o e-mail digitado para o pedido de redefinição. */
export function LoginForm({ autoFocus, onForgotPassword }: { autoFocus: boolean; onForgotPassword: (email: string) => void }) {
  const queryClient = useQueryClient();
  const form = useForm<LoginValues>({ resolver: zodResolver(loginSchema), defaultValues: { email: '', password: '' } });
  const { errors } = form.formState;
  const mutation = useMutation({
    gcTime: 0, // as variáveis levam a senha: não ficam no cache de mutações depois do uso
    mutationFn: (values: LoginValues) => api.login(values.email, values.password),
    onSuccess: async () => {
      for (const key of ['companies', 'company', 'customers', 'services', 'sales', 'sale']) queryClient.removeQueries({ queryKey: [key] });
      await queryClient.invalidateQueries({ queryKey: ['me'] });
    },
  });
  const submit = form.handleSubmit(async (values) => { await mutation.mutateAsync(values).catch(() => undefined); });

  return <form onSubmit={(event) => { void submit(event); }} noValidate>
    <div className="field">
      <label htmlFor="login-email">E-mail</label>
      <input id="login-email" type="email" autoComplete="email" placeholder="voce@empresa.com.br" autoFocus={autoFocus} aria-invalid={Boolean(errors.email)} aria-describedby={errors.email ? 'login-email-error' : undefined} {...form.register('email')} />
      {errors.email && <small id="login-email-error" className="field-error">{errors.email.message}</small>}
    </div>
    <div className="field">
      <label htmlFor="login-password">Senha</label>
      <input id="login-password" type="password" autoComplete="current-password" aria-invalid={Boolean(errors.password)} aria-describedby={errors.password ? 'login-password-error' : undefined} {...form.register('password')} />
      {errors.password && <small id="login-password-error" className="field-error">{errors.password.message}</small>}
    </div>
    <div className="auth-forgot"><button type="button" onClick={() => onForgotPassword(form.getValues('email'))}>Esqueci minha senha</button></div>
    {mutation.isError && <div className="inline-error" role="alert">{mutation.error instanceof ApiError ? mutation.error.message : 'Não foi possível continuar.'}</div>}
    <button className="button button--primary auth-submit" type="submit" disabled={mutation.isPending}>{mutation.isPending ? 'Aguarde...' : 'Entrar no GestãoNF'}<ArrowRight size={17} aria-hidden="true" /></button>
  </form>;
}
