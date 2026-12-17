import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowUp, ChevronRight, RotateCcw, X } from 'lucide-react';
import { api, type Company, type SupportMessage } from '../../api/client';
import { exportableReports } from '../reports/report-definitions';
import { usePermissions } from '../permissions/usePermissions';
import { QuickActions } from './QuickActions';
import { ReportPdfForm } from './ReportPdfForm';
import { SupportBlocks } from './SupportBlocks';
import { HelpArticleView, HelpTopics } from './SupportHelp';
import { SupportText } from './SupportText';
import ninaSprite from './nina-sprite.webp';

type View = 'chat' | 'report' | 'topics' | { article: string };

/**
 * A ajuda é estática e não depende de empresa. Conversa, relatório e ações só existem para uma empresa identificada:
 * a do contexto da tela (única), a única que oferece o assistente, ou a escolhida aqui. A empresa fica até fechar o painel
 * ou até outra escolha explícita; mudanças de filtro da página não redirecionam uma conversa aberta.
 */
export function SupportPanel({ companyId, userId, closing, onClose }: { companyId?: string; userId: string; closing: boolean; onClose: () => void }) {
  const queryClient = useQueryClient();
  const companies = useQuery({ queryKey: ['companies'], queryFn: api.companies });
  const assistantCompanies: Company[] = companies.data?.filter(item => item.permissions.includes('support.assistant')) ?? [];
  // undefined: sem escolha (uma única empresa com assistente vale como alvo); null: a pessoa pediu para trocar.
  const [chosen, setChosen] = useState<string | null | undefined>(companyId);
  const active = chosen === null ? undefined : chosen ?? (assistantCompanies.length === 1 ? assistantCompanies[0].id : undefined);
  const key = ['support-conversation', userId, active];
  const access = usePermissions(active);
  const assistant = !!active && access.can('support.assistant');
  const needsTarget = !active && assistantCompanies.length > 0;
  const canSwitch = assistantCompanies.some(item => item.id !== active);
  const activeName = companies.data?.find(item => item.id === active)?.tradeName;
  const canReport = !!active && exportableReports(access.can).length > 0;
  // Sem a chave, a conversa não é pedida (o servidor negaria) e o painel mostra só tópicos e artigos.
  const conversation = useQuery({ queryKey: key, queryFn: () => api.supportConversation(active!), enabled: assistant });
  const [view, setView] = useState<View>('chat');
  const shown: View = needsTarget ? (view === 'report' ? 'chat' : view) : !assistant && (view === 'chat' || view === 'report') ? 'topics' : view;
  /** Uma query desabilitada fica `isPending` para sempre: só há carregamento quando ela está ativa. */
  const loading = assistant && conversation.isPending;
  const [text, setText] = useState('');
  const listRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const panelRef = useRef<HTMLElement>(null);
  const titleRef = useRef<HTMLElement>(null);
  const focused = useRef(false);
  const [announcement, setAnnouncement] = useState('');
  const refresh = () => queryClient.invalidateQueries({ queryKey: key });
  // Quando o elemento focado some da tela (troca de visão, cartão confirmado), o foco volta ao painel.
  const restoreFocus = (preferInput = false) => window.requestAnimationFrame(() => {
    const active = document.activeElement;
    if (active && active !== document.body) return;
    if (preferInput && inputRef.current && !inputRef.current.disabled) inputRef.current.focus();
    else panelRef.current?.focus();
  });
  const send = useMutation({ mutationFn: (value: string) => api.supportSend(active!, value), onSuccess: (result) => { setText(''); setAnnouncement(announce(result.messages)); return refresh(); }, onSettled: () => restoreFocus(true) });
  const reset = useMutation({ mutationFn: () => api.supportReset(active!), onSuccess: () => { send.reset(); setText(''); setView('chat'); setAnnouncement(''); return refresh(); } });
  const messages = conversation.data?.conversation?.messages ?? [];
  const aiEnabled = conversation.data?.aiEnabled ?? false;
  const empty = !loading && !messages.length && !send.isPending;

  useEffect(() => { listRef.current?.scrollTo({ top: listRef.current.scrollHeight }); }, [messages.length, send.isPending, view]);
  // Foco: o painel recebe o foco ao abrir; quando a conversa carrega, vai para o campo de mensagem (ou para o título, sem IA).
  useEffect(() => { panelRef.current?.focus(); }, []);
  useEffect(() => {
    if (loading || focused.current) return;
    focused.current = true;
    if (aiEnabled && inputRef.current) inputRef.current.focus();
    else titleRef.current?.focus();
  }, [loading, aiEnabled]);
  useEffect(() => { if (focused.current) restoreFocus(true); }, [view]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    const input = inputRef.current;
    if (!input) return;
    input.style.height = 'auto';
    input.style.height = `${Math.min(input.scrollHeight, 112)}px`;
  }, [text, view]);

  // Esc só fecha quando o foco está no painel; modais da página tratam o próprio Esc.
  function onKeyDown(event: KeyboardEvent) {
    if (event.key === 'Escape' && !event.defaultPrevented) onClose();
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    const value = text.trim();
    if (value && aiEnabled && !send.isPending && !reset.isPending) send.mutate(value);
  }
  const prompt = (value: string) => { setView('chat'); if (aiEnabled && !send.isPending && !reset.isPending) send.mutate(value); };
  const shortcuts = (layout: 'list' | 'chips') => <QuickActions aiEnabled={aiEnabled} canReport={canReport} layout={layout} onReport={() => setView('report')} onTopics={() => setView('topics')} onPrompt={prompt} />;

  const subtitle = !assistant ? 'Ajuda do GestãoNF' : send.isPending ? 'digitando...' : aiEnabled ? 'Assistente virtual do GestãoNF' : 'Atalhos de ajuda';

  // O painel é a fala da Nina: um balão cujo rabicho aponta para ela, no canto da tela.
  return <aside id="support-panel" ref={panelRef} tabIndex={-1} onKeyDown={onKeyDown} className="support-panel" data-state={closing ? 'closed' : 'open'} role="dialog" aria-label="Nina, ajuda do GestãoNF">
    <svg className="support-panel__tail" viewBox="0 0 34 22" aria-hidden="true" focusable="false">
      <path className="support-panel__tail-fill" d="M0 0H34V2C31 9 31 15 33 21C23 18 13 11 6 2V0Z" />
      <path className="support-panel__tail-line" d="M6 1.5C13 11 23 18 33 21C31 15 31 9 31 1.5" />
    </svg>
    <header className="support-panel__header">
      <span className="support-panel__face" style={{ backgroundImage: `url(${ninaSprite})` }} aria-hidden="true" />
      <div className="support-panel__title">
        <strong ref={titleRef} tabIndex={-1}>Nina</strong>
        <span>{subtitle}</span>
      </div>
      <div className="support-panel__tools">
        {assistant && <button type="button" className="support-tool" aria-label="Nova conversa" title="Nova conversa" disabled={reset.isPending || send.isPending || !messages.length} onClick={() => reset.mutate()}><RotateCcw size={16} /></button>}
        <button type="button" className="support-tool" aria-label="Fechar ajuda" title="Fechar" onClick={onClose}><X size={18} /></button>
      </div>
    </header>
    <div className="support-sr" role="status" aria-live="polite">{announcement}</div>
    {assistant && <div className="support-target"><span>Falando de <strong>{activeName}</strong></span>{canSwitch && <button type="button" className="support-link" disabled={send.isPending || reset.isPending} onClick={() => { setChosen(null); setView('chat'); }}>Trocar empresa</button>}</div>}
    {shown === 'report' && active ? <div className="support-body"><ReportPdfForm companyId={active} onBack={() => setView('chat')} /></div>
      : shown === 'topics' ? <div className="support-body"><HelpTopics userId={userId} companyId={active} onBack={assistant || needsTarget ? () => setView('chat') : undefined} onOpen={(id) => setView({ article: id })} /></div>
      : typeof shown === 'object' ? <div className="support-body"><HelpArticleView userId={userId} companyId={active} id={shown.article} onBack={() => setView('topics')} /></div>
      : needsTarget ? <div className="support-body support-target-choice">
        <div className="support-empty">
          <h3>Em qual empresa?</h3>
          <p>Cada conversa comigo fica guardada numa empresa. Escolha onde quer continuar; os guias abaixo valem para todas.</p>
          <ul>{assistantCompanies.map(item => <li key={item.id}><button type="button" className="support-topic" aria-label={`Conversar com a Nina sobre ${item.tradeName}`} onClick={() => setChosen(item.id)}><span>{item.tradeName}</span><ChevronRight size={15} aria-hidden="true" /></button></li>)}</ul>
        </div>
        {shortcuts('list')}
      </div>
      : <>
        <div className="support-messages support-body" ref={listRef}>
          {loading && <p className="support-muted">Carregando...</p>}
          {conversation.isError && <div className="support-notice support-notice--error" role="alert">Não foi possível carregar a conversa. <button type="button" className="support-link" onClick={() => conversation.refetch()}>Tentar novamente</button></div>}
          {empty && <div className="support-empty">
            <h3>Oi, eu sou a Nina.</h3>
            <p>{aiEnabled ? 'Me conte sua dúvida sobre o GestãoNF ou comece por aqui:' : 'Comece por um destes caminhos:'}</p>
            {shortcuts('list')}
          </div>}
          {messages.map((message) => <div key={message.id} className={`support-message support-message--${message.role}`}>
            <SupportBlocks companyId={active!} blocks={message.blocks} onActionSettled={() => refresh().finally(() => restoreFocus())} />
          </div>)}
          {send.isPending && <>
            <div className="support-message support-message--user"><SupportText text={send.variables ?? ''} /></div>
            <div className="support-message support-message--assistant support-typing" role="status" aria-label="Nina digitando"><i /><i /><i /></div>
          </>}
          {send.isError && <p className="support-notice support-notice--error" role="alert">{send.error.message}</p>}
          {reset.isError && <p className="support-notice support-notice--error" role="alert">{reset.error.message}</p>}
        </div>
        {!empty && !loading && shortcuts('chips')}
        <form className="support-input" onSubmit={submit}>
          <textarea ref={inputRef} aria-label="Mensagem para a Nina" placeholder={aiEnabled ? 'Escreva para a Nina...' : 'Conversa com a Nina desativada'} disabled={!aiEnabled || send.isPending || reset.isPending}
            maxLength={1000} rows={1} value={text} onChange={(event) => setText(event.target.value)}
            onKeyDown={(event) => { if (event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); event.currentTarget.form?.requestSubmit(); } }} />
          <button className="support-send" aria-label="Enviar" title="Enviar" disabled={!aiEnabled || send.isPending || reset.isPending || !text.trim()}><ArrowUp size={17} strokeWidth={2.4} /></button>
        </form>
      </>}
  </aside>;
}

function announce(messages: SupportMessage[]) {
  const reply = messages.find((message) => message.role === 'assistant');
  const parts = (reply?.blocks ?? []).flatMap((block) => block.type === 'text' || block.type === 'notice' ? [block.text.replace(/\*\*|^#+\s|^\s*[-*•]\s|^\s*\d+[.)]\s/gm, '')] : block.type === 'action' ? ['Cadastro aguardando sua confirmação.'] : []);
  return parts.join(' ') || 'Resposta do assistente recebida.';
}
