import { useEffect, useRef, useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import { zodResolver } from '@hookform/resolvers/zod';
import { useForm } from 'react-hook-form';
import { z } from 'zod';
import { CircleAlert, KeyRound, LogOut } from 'lucide-react';
import { api, ApiError } from '../../api/client';

/** Espelha `newPasswordSchema` do backend para orientar antes do envio; o servidor continua sendo a regra (Spec Endurecimento E3.5). */
const passwordSchema = z.object({
  currentPassword: z.string().min(1, 'Informe a senha atual.'),
  newPassword: z.string().min(12, 'A senha deve ter pelo menos 12 caracteres.').max(128, 'A senha deve ter no máximo 128 caracteres.'),
  confirmation: z.string(),
}).refine((values) => values.newPassword === values.confirmation, { path: ['confirmation'], message: 'As senhas precisam ser iguais.' });
type PasswordValues = z.infer<typeof passwordSchema>;
type PasswordField = keyof PasswordValues;
const EMPTY: PasswordValues = { currentPassword: '', newPassword: '', confirmation: '' };

/** Erros do servidor que pertencem a um campo do formulário. */
function serverFieldError(error: unknown): { field: PasswordField; message: string } | null {
  if (!(error instanceof ApiError)) return null;
  if (error.code === 'CURRENT_PASSWORD_INVALID') return { field: 'currentPassword', message: error.message };
  if (error.code === 'PASSWORD_UNCHANGED') return { field: 'newPassword', message: error.message };
  return null;
}

export function SecuritySection() {
  const form = useForm<PasswordValues>({ resolver: zodResolver(passwordSchema), defaultValues: EMPTY });
  const { errors, isSubmitting } = form.formState;
  const [passwordNotice, setPasswordNotice] = useState('');
  const [revokeNotice, setRevokeNotice] = useState('');
  const [confirmingRevoke, setConfirmingRevoke] = useState(false);
  const passwordInFlight = useRef(false);
  const revokeInFlight = useRef(false);
  const revokeDialog = useRef<HTMLDialogElement>(null);
  const revokeTrigger = useRef<HTMLButtonElement>(null);

  const changePassword = useMutation({
    gcTime: 0, // as variáveis levam a senha: não ficam no cache de mutações depois do uso
    mutationFn: (values: PasswordValues) => api.changePassword(values.currentPassword, values.newPassword),
    onSuccess: () => {
      form.reset(EMPTY);
      setPasswordNotice('Senha alterada. As sessões nos outros dispositivos foram encerradas.');
    },
    onError: (error) => {
      const fieldError = serverFieldError(error);
      if (fieldError) form.setError(fieldError.field, { message: fieldError.message }, { shouldFocus: true });
    },
  });
  const revoke = useMutation({
    mutationFn: api.revokeOtherSessions,
    onSuccess: () => {
      setConfirmingRevoke(false);
      setRevokeNotice('Sessões encerradas nos outros dispositivos.');
    },
  });

  // O <dialog> nativo é um sistema externo ao React: abrir e fechar segue o estado.
  useEffect(() => {
    const dialog = revokeDialog.current;
    if (!dialog) return;
    if (confirmingRevoke && !dialog.open) dialog.showModal();
    if (!confirmingRevoke && dialog.open) {
      dialog.close();
      revokeTrigger.current?.focus();
    }
  }, [confirmingRevoke]);

  const submitPassword = form.handleSubmit(async (values) => {
    if (passwordInFlight.current) return;
    passwordInFlight.current = true;
    setPasswordNotice('');
    try {
      await changePassword.mutateAsync(values);
    } catch {
      // O erro é exibido a partir do estado da mutação (campo ou alerta geral).
    } finally {
      passwordInFlight.current = false;
    }
  });

  function openRevoke() {
    setRevokeNotice('');
    revoke.reset();
    setConfirmingRevoke(true);
  }

  function confirmRevoke() {
    if (revokeInFlight.current) return;
    revokeInFlight.current = true;
    revoke.mutate(undefined, { onSettled: () => { revokeInFlight.current = false; } });
  }

  const generalError = changePassword.error && !serverFieldError(changePassword.error) ? changePassword.error.message : '';
  const pending = isSubmitting || changePassword.isPending;
  const describedBy = (field: PasswordField, hint?: string) =>
    [errors[field] ? `security-${field}-error` : '', hint ?? ''].filter(Boolean).join(' ') || undefined;

  return <section className="profile-card security-card" aria-labelledby="security-title">
    <header className="security-card__header">
      <h2 id="security-title">Segurança</h2>
      <p>Altere sua senha ou encerre o acesso nos outros dispositivos.</p>
    </header>
    <form className="profile-fields" noValidate onSubmit={(event) => { void submitPassword(event); }}>
      <h3>Alterar senha</h3>
      <label htmlFor="security-currentPassword">Senha atual</label>
      <input id="security-currentPassword" type="password" autoComplete="current-password" aria-invalid={Boolean(errors.currentPassword)} aria-describedby={describedBy('currentPassword')} {...form.register('currentPassword')} />
      {errors.currentPassword && <small id="security-currentPassword-error" className="security-card__error">{errors.currentPassword.message}</small>}
      <label htmlFor="security-newPassword">Nova senha</label>
      <input id="security-newPassword" type="password" autoComplete="new-password" aria-invalid={Boolean(errors.newPassword)} aria-describedby={describedBy('newPassword', 'security-newPassword-hint')} {...form.register('newPassword')} />
      {errors.newPassword && <small id="security-newPassword-error" className="security-card__error">{errors.newPassword.message}</small>}
      <small id="security-newPassword-hint">Use de 12 a 128 caracteres.</small>
      <label htmlFor="security-confirmation">Confirmar nova senha</label>
      <input id="security-confirmation" type="password" autoComplete="new-password" aria-invalid={Boolean(errors.confirmation)} aria-describedby={describedBy('confirmation')} {...form.register('confirmation')} />
      {errors.confirmation && <small id="security-confirmation-error" className="security-card__error">{errors.confirmation.message}</small>}
      {generalError && <div className="profile-message profile-message--error" role="alert"><CircleAlert size={17} aria-hidden="true" />{generalError}</div>}
      <div role="status" aria-live="polite">{passwordNotice && <p className="profile-message profile-message--success">{passwordNotice}</p>}</div>
      <button type="submit" className="button button--primary" disabled={pending}><KeyRound size={16} aria-hidden="true" />{pending ? 'Alterando…' : 'Alterar senha'}</button>
    </form>
    <div className="security-card__sessions">
      <h3>Sessões em outros dispositivos</h3>
      <p>Encerra o acesso em todos os outros navegadores e aplicativos. Este dispositivo continua conectado.</p>
      <button ref={revokeTrigger} type="button" className="button" onClick={openRevoke}><LogOut size={16} aria-hidden="true" />Encerrar sessões em outros dispositivos</button>
      <div role="status" aria-live="polite">{revokeNotice && <p className="profile-message profile-message--success">{revokeNotice}</p>}</div>
    </div>
    <dialog ref={revokeDialog} className="confirm-card" aria-labelledby="security-revoke-title" onCancel={(event) => {
      event.preventDefault();
      if (!revoke.isPending) setConfirmingRevoke(false);
    }}>
      <h2 id="security-revoke-title">Encerrar sessões em outros dispositivos?</h2>
      <p>Os outros dispositivos precisarão entrar de novo.</p>
      {revoke.error && <p className="profile-message profile-message--error" role="alert">{revoke.error.message}</p>}
      <div className="confirm-card__actions">
        <button type="button" className="button button--secondary" disabled={revoke.isPending} onClick={() => setConfirmingRevoke(false)}>Cancelar</button>
        <button type="button" className="button button--danger" disabled={revoke.isPending} onClick={confirmRevoke}>{revoke.isPending ? 'Encerrando…' : 'Encerrar sessões'}</button>
      </div>
    </dialog>
  </section>;
}
