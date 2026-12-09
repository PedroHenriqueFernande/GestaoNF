import { useEffect, useState } from 'react';
import { LockKeyhole, ShieldCheck, Sparkles } from 'lucide-react';
import { useLocation, useNavigate } from 'react-router';
import { Brand } from '../../components/Brand';
import heroImage from '../../assets/auth/nero-whatsapp.webp';
import heroImageSmall from '../../assets/auth/nero-whatsapp-960.webp';
import { ForgotPasswordForm } from './ForgotPasswordForm';
import { LoginForm } from './LoginForm';
import { RegisterForm } from './RegisterForm';
import { SignupCodeForm } from './SignupCodeForm';
import './auth.css';

type Mode = 'login' | 'register' | 'verify' | 'forgot';
/** Cadastro à espera do código: só o e-mail, o intervalo de reenvio e o comprovante (C-E5.1), sempre em memória. A senha não sai do RegisterForm. */
type PendingSignup = { email: string; resendAfterSeconds: number; signupTicket: string };

const HEADINGS: Record<Mode, { title: string; hint: string }> = {
  login: { title: 'Bem-vindo de volta', hint: 'Entre para acessar o sistema.' },
  register: { title: 'Criar sua conta', hint: 'Crie sua conta. Em seguida, cadastre sua empresa para acessar o sistema.' },
  verify: { title: 'Confirme seu e-mail', hint: 'Se este e-mail puder ser usado para criar uma conta, você receberá um código de 6 dígitos em instantes. Ele vale por 15 minutos.' },
  forgot: { title: 'Redefinir senha', hint: 'Informe seu e-mail. Se houver uma conta, enviaremos um link para criar uma nova senha.' },
};

export function AuthScreen() {
  const location = useLocation();
  const navigate = useNavigate();
  const requestedMode: unknown = location.state;
  const startInForgot = typeof requestedMode === 'object' && requestedMode !== null
    && 'authMode' in requestedMode && requestedMode.authMode === 'forgot';
  const [mode, setMode] = useState<Mode>(startInForgot ? 'forgot' : 'login');
  // C-E4.6: o modo inicial vem do state do router e é consumido uma vez; recarregar ou voltar ao login não o reabre.
  useEffect(() => {
    if (startInForgot) navigate(location.pathname, { replace: true, state: null });
  }, [startInForgot, navigate, location.pathname]);
  const [forgotEmail, setForgotEmail] = useState('');
  const [pendingSignup, setPendingSignup] = useState<PendingSignup | null>(null);
  // Só depois de uma troca de modo feita pela pessoa: o botão clicado some, e o foco vai ao primeiro campo do formulário novo.
  const [focusFirstField, setFocusFirstField] = useState(false);

  function changeMode(next: Mode) {
    setMode(next);
    setFocusFirstField(true);
  }

  const heading = HEADINGS[mode];
  return (
    <main className="auth-layout">
      <section className="auth-visual" aria-label="Conheça o GestãoNF">
        <div className="auth-visual__brand"><Brand /></div>
        <figure className="auth-visual__media">
          <img
            src={heroImage}
            srcSet={`${heroImageSmall} 960w, ${heroImage} 1507w`}
            sizes="(max-width: 960px) 100vw, 60vw"
            width={1507}
            height={940}
            fetchPriority="high"
            decoding="async"
            alt="Empreendedor pede ao Nero, por áudio no WhatsApp, para lançar uma venda e emitir a nota fiscal; o Nero responde com a venda registrada e o PDF da NFS-e."
          />
        </figure>
        <div className="auth-visual__caption">
          <p className="auth-visual__eyebrow"><Sparkles size={14} aria-hidden="true" /> NERO · SEU ASSISTENTE NO WHATSAPP</p>
          <h1>Venda, emita e gerencie.<br /><span>Sem perder tempo.</span></h1>
          <p className="auth-visual__lead">Peça por mensagem ou áudio: o Nero lança a venda e emite a nota fiscal para você.</p>
        </div>
      </section>
      <section className="auth-panel" aria-label="Acesso ao GestãoNF">
        <div className="auth-panel__brand"><Brand /></div>
        <div className="auth-card">
          <div className="auth-card__icon"><LockKeyhole size={22} /></div>
          <p className="eyebrow">ACESSO AO SISTEMA</p>
          <h2>{heading.title}</h2>
          <p className="auth-card__hint">{heading.hint}</p>
          {mode === 'login' && <LoginForm autoFocus={focusFirstField} onForgotPassword={(email) => { setForgotEmail(email); changeMode('forgot'); }} />}
          {mode === 'forgot' && <ForgotPasswordForm initialEmail={forgotEmail} onBack={() => changeMode('login')} />}
          {mode === 'register' && <RegisterForm autoFocus={focusFirstField} onCodeSent={(email, started) => { setPendingSignup({ email, resendAfterSeconds: started.resendAfterSeconds, signupTicket: started.signupTicket }); changeMode('verify'); }} />}
          {mode === 'verify' && pendingSignup && <SignupCodeForm
            email={pendingSignup.email}
            resendAfterSeconds={pendingSignup.resendAfterSeconds}
            signupTicket={pendingSignup.signupTicket}
            onUseAnotherEmail={() => { setPendingSignup(null); changeMode('register'); }}
            onGoToLogin={() => { setPendingSignup(null); changeMode('login'); }}
          />}
          {(mode === 'login' || mode === 'register') && <div className="auth-switch">{mode === 'login' ? 'Ainda não tem uma conta?' : 'Já tem uma conta?'} <button type="button" onClick={() => changeMode(mode === 'login' ? 'register' : 'login')}>{mode === 'login' ? 'Criar conta' : 'Entrar'}</button></div>}
        </div>
        <footer className="auth-footer"><ShieldCheck size={13} aria-hidden="true" /> Dados separados por empresa · GestãoNF</footer>
      </section>
    </main>
  );
}
