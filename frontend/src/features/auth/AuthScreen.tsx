import { useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { zodResolver } from '@hookform/resolvers/zod';
import { ArrowRight, LockKeyhole, ShieldCheck, Sparkles } from 'lucide-react';
import { useForm } from 'react-hook-form';
import { z } from 'zod';
import { api, ApiError } from '../../api/client';
import { Brand } from '../../components/Brand';
import heroImage from '../../assets/auth/nero-whatsapp.webp';
import heroImageSmall from '../../assets/auth/nero-whatsapp-960.webp';
import './auth.css';

const schema = z.object({
  name: z.string(),
  email: z.email('Informe um e-mail válido.'),
  password: z.string().min(12, 'A senha deve ter pelo menos 12 caracteres.'),
});
type Values = z.infer<typeof schema>;

export function AuthScreen() {
  const queryClient = useQueryClient();
  const [mode, setMode] = useState<'login' | 'register'>('login');
  const form = useForm<Values>({ resolver: zodResolver(schema), defaultValues: { name: '', email: '', password: '' } });
  const mutation = useMutation({
    mutationFn: (values: Values) => mode === 'login'
      ? api.login(values.email, values.password)
      : api.register(values.name.trim(), values.email, values.password),
    onSuccess: async () => {
      for (const key of ['companies', 'company', 'customers', 'services', 'sales', 'sale']) queryClient.removeQueries({ queryKey: [key] });
      await queryClient.invalidateQueries({ queryKey: ['me'] });
    },
  });

  function changeMode(next: 'login' | 'register') {
    setMode(next);
    mutation.reset();
    form.clearErrors();
  }

  async function submit(values: Values) {
    if (mode === 'register') {
      if (!values.name.trim()) { form.setError('name', { message: 'Informe seu nome.' }); return; }
    }
    await mutation.mutateAsync(values).catch(() => undefined);
  }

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
          <h2>{mode === 'login' ? 'Bem-vindo de volta' : 'Criar sua conta'}</h2>
          <p className="auth-card__hint">{mode === 'login' ? 'Entre para acessar o sistema.' : 'Crie sua conta. Em seguida, cadastre sua empresa para acessar o sistema.'}</p>
          <form onSubmit={form.handleSubmit(submit)} noValidate>
            {mode === 'register' && <>
              <label className="field"><span>Seu nome <b>*</b></span><input autoComplete="name" placeholder="Nome completo" {...form.register('name')} aria-invalid={!!form.formState.errors.name} />{form.formState.errors.name && <small className="field-error">{form.formState.errors.name.message}</small>}</label>
            </>}
            <label className="field"><span>E-mail <b>*</b></span><input type="email" autoComplete="email" placeholder="voce@empresa.com.br" {...form.register('email')} aria-invalid={!!form.formState.errors.email} />{form.formState.errors.email && <small className="field-error">{form.formState.errors.email.message}</small>}</label>
            <label className="field"><span>Senha <b>*</b></span><input type="password" autoComplete={mode === 'login' ? 'current-password' : 'new-password'} placeholder="Mínimo de 12 caracteres" {...form.register('password')} aria-invalid={!!form.formState.errors.password} />{form.formState.errors.password && <small className="field-error">{form.formState.errors.password.message}</small>}</label>
            {mutation.isError && <div className="inline-error" role="alert">{mutation.error instanceof ApiError ? mutation.error.message : 'Não foi possível continuar.'}</div>}
            <button className="button button--primary auth-submit" type="submit" disabled={mutation.isPending}>{mutation.isPending ? 'Aguarde...' : mode === 'login' ? 'Entrar no GestãoNF' : 'Criar conta'}<ArrowRight size={17} /></button>
          </form>
          <div className="auth-switch">{mode === 'login' ? 'Ainda não tem uma conta?' : 'Já tem uma conta?'} <button type="button" onClick={() => changeMode(mode === 'login' ? 'register' : 'login')}>{mode === 'login' ? 'Criar conta' : 'Entrar'}</button></div>
        </div>
        <footer className="auth-footer"><ShieldCheck size={13} aria-hidden="true" /> Dados separados por empresa · GestãoNF</footer>
      </section>
    </main>
  );
}
