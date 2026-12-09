import { ServiceUnavailableException, type Logger } from '@nestjs/common';
import { webOrigin } from '../common/web-origin.js';
import { SIGNUP_CODE_TTL_MS } from '../common/one-time-code.js';
import { escapeEmailHtml, renderEmail } from '../emails/email-template.js';
import { accountEmailUnavailable, emailErrorCode, type EmailsService, type EmailTransaction } from '../emails/emails.service.js';

/** Conteúdo pronto de um e-mail de conta (Spec Endurecimento E4.1). Textos exatamente como na Spec. */
export type AccountEmailContent = { subject: string; text: string; html: string };

const BRAND = 'GestãoNF';
const BRASILIA = new Intl.DateTimeFormat('pt-BR', { timeZone: 'America/Sao_Paulo', dateStyle: 'short', timeStyle: 'short' });

/** Data e hora de Brasília, como aparece no aviso de senha alterada. */
export const brasiliaDateTime = (date: Date) => BRASILIA.format(date);

function requireWebOrigin(): URL {
  const base = webOrigin();
  if (!base) throw accountEmailUnavailable();
  return base;
}

/** O texto leva o link por extenso (clientes sem HTML); o HTML ganha o botão, no padrão do convite (`emails.service.ts`). */
function withAction(subject: string, message: string, action: { label: string; href: string }): AccountEmailContent {
  const content = renderEmail(BRAND, subject, `${message}\n\n${action.href}`);
  const button = `<p><a href="${escapeEmailHtml(action.href)}" style="display:inline-block;background:#126b82;color:white;padding:12px 20px;text-decoration:none;border-radius:4px">${escapeEmailHtml(action.label)}</a></p>`;
  return { subject, text: content.text, html: content.html.replace('</h1>', `</h1>${button}`) };
}

/** Link de redefinição. O token vai no fragmento: não chega aos logs de servidor nem ao Referer (padrão do convite). */
export function passwordResetLink(token: string): string {
  const link = new URL('/redefinir-senha', requireWebOrigin());
  link.hash = `token=${token}`;
  return link.href;
}

/** Spec Endurecimento E4.1, PASSWORD_RESET. */
export function passwordResetEmail(link: string): AccountEmailContent {
  return withAction('Redefinição de senha do GestãoNF',
    'Recebemos um pedido para redefinir a sua senha. Use o link abaixo em até 30 minutos. Se não foi você, ignore este e-mail; sua senha continua a mesma.',
    { label: 'Criar nova senha', href: link });
}

/** Spec Endurecimento E4.1, PASSWORD_CHANGED. O link leva à tela de login (a raiz mostra o login a quem não tem sessão). */
export function passwordChangedEmail(changedAt: Date): AccountEmailContent {
  const origin = requireWebOrigin().origin;
  return withAction('Sua senha do GestãoNF foi alterada',
    `A senha da sua conta foi alterada em ${brasiliaDateTime(changedAt)}. Se não foi você, redefina sua senha agora em ${origin}.`,
    { label: 'Ir para o login', href: new URL('/', origin).href });
}

/**
 * Plan Endurecimento E4 (decisão): PASSWORD_CHANGED é aviso. E-mail de conta indisponível não desfaz a troca nem a redefinição.
 * A chave usa a versão de autenticação nova, que muda a cada troca: uma mensagem por troca.
 */
export async function enqueuePasswordChangedInTx(
  emails: EmailsService, tx: EmailTransaction, user: { id: string; email: string }, authVersion: number, changedAt: Date, logger: Logger,
): Promise<void> {
  try {
    await emails.enqueueAccountEmailInTx(tx, { purpose: 'PASSWORD_CHANGED', to: user.email, key: `password-changed/${user.id}/${authVersion}`, ...passwordChangedEmail(changedAt) });
  } catch (error) {
    if (!(error instanceof ServiceUnavailableException)) throw error;
    logger.warn({ event: 'password_changed_email_unavailable', userId: user.id, code: emailErrorCode(error) ?? 'WEB_ORIGIN_INVALID' });
  }
}

/** Spec Endurecimento E5.8, SIGNUP_CODE. O código não vai no assunto, para não aparecer em notificações. Vai cifrado. */
export function signupCodeEmail(code: string): AccountEmailContent {
  const subject = 'Código de verificação do GestãoNF';
  const minutes = SIGNUP_CODE_TTL_MS / 60_000;
  return { subject, ...renderEmail(BRAND, subject, `Use o código ${code} para confirmar seu e-mail e criar sua conta no GestãoNF. Ele vale por ${minutes} minutos. Se você não pediu este cadastro, ignore este e-mail.`) };
}

/** Spec Endurecimento E5.8, SIGNUP_EXISTING_ACCOUNT. Sem segredo: vai em texto simples. Lança 503 se WEB_ORIGIN for inválido. */
export function signupExistingAccountEmail(): AccountEmailContent {
  const subject = 'Você já tem uma conta no GestãoNF';
  const origin = requireWebOrigin().origin;
  return { subject, ...renderEmail(BRAND, subject, `Recebemos um pedido de cadastro com este e-mail, mas ele já tem uma conta. Para acessar, entre com sua senha ou use "Esqueci minha senha" na tela de login: ${origin}. Se não foi você, ignore este e-mail.`) };
}
