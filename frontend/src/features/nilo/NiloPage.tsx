import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, Camera, CheckCircle2, ExternalLink, Link2, LoaderCircle, MessageCircle, ShieldCheck, Smartphone, Unlink } from 'lucide-react';
import QRCode from 'qrcode';
import { Link, useSearchParams } from 'react-router';
import { canOpenScreen } from '@gestaonf/permissions';
import { api, type User, type WhatsAppLinkChallenge } from '../../api/client';
import { WorkspaceLayout } from '../../components/WorkspaceLayout';
import { permissionView } from '../permissions/usePermissions';
import './nilo.css';

type ChallengeOptions = { companyId: string; mode: 'NEW_NUMBER' | 'EXISTING_NUMBER'; linkId?: string };
type Pairing = { challenge: WhatsAppLinkChallenge; options: ChallengeOptions };
const UUID = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const phoneLabel = (phone: string | null) => phone ? `+${phone.replace(/\D/g, '')}` : 'Número verificado';

export function NiloPage({ user }: { user: User }) {
  const queryClient = useQueryClient();
  const [pairing, setPairing] = useState<Pairing | null>(null);
  const [selectedNumber, setSelectedNumber] = useState('');
  const [qrCode, setQrCode] = useState('');
  const [message, setMessage] = useState('');
  const [params] = useSearchParams();
  const companies = useQuery({ queryKey: ['companies'], queryFn: api.companies });
  // O vínculo pertence a uma empresa identificada na URL ou única elegível; sem isso nada é consultado nem escolhido por padrão.
  const eligible = companies.data?.filter(item => canOpenScreen(permissionView(companies.data, item.id).viewer, 'nero')) ?? [];
  const requested = params.get('empresa');
  const requestedCompany = requested === null ? undefined : eligible.find(item => UUID.test(requested) && item.id === requested.toLowerCase());
  const chosen = requested !== null ? requestedCompany : eligible.length === 1 ? eligible[0] : undefined;
  const blocked = requested !== null && !!companies.data && !requestedCompany;
  const companyId = chosen?.id ?? '';
  const companyName = chosen?.tradeName ?? 'esta empresa';
  const challenge = pairing?.options.companyId === companyId ? pairing.challenge : null;
  const challengeCompany = challenge ? pairing!.options.companyId : '';
  useEffect(() => { setPairing(null); setSelectedNumber(''); setMessage(''); }, [companyId]);
  useEffect(() => {
    let active = true;
    setQrCode('');
    if (challenge) QRCode.toDataURL(challenge.waLink, { width: 280, margin: 1, color: { dark: '#102a37', light: '#ffffff' }, errorCorrectionLevel: 'M' })
      .then((value) => { if (active) setQrCode(value); }).catch(() => { if (active) setMessage('Não foi possível desenhar o QR Code. Use Abrir no WhatsApp.'); });
    return () => { active = false; };
  }, [challenge]);

  const status = useQuery({ queryKey: ['whatsapp-link', companyId], queryFn: () => api.whatsappLinkStatus(companyId), enabled: !!companyId });
  const undelivered = useQuery({ queryKey: ['whatsapp-undelivered', companyId], queryFn: () => api.whatsappUndelivered(companyId), enabled: !!companyId && !!status.data?.linked, refetchInterval: 60_000 });
  const numbers = status.data?.verifiedNumbers ?? [];
  const numberId = numbers.some((number) => number.id === selectedNumber) ? selectedNumber : numbers[0]?.id ?? '';
  const challengeStatus = useQuery({
    queryKey: ['whatsapp-challenge', challengeCompany, challenge?.challengeId],
    queryFn: () => api.whatsappChallengeStatus(challengeCompany, challenge!.challengeId), enabled: !!challengeCompany && !!challenge,
    refetchInterval: (query) => ['PENDING', 'CANDIDATE'].includes(query.state.data?.status ?? 'PENDING') ? 2_000 : false,
  });
  const create = useMutation({
    mutationFn: ({ companyId: target, ...input }: ChallengeOptions) => api.createWhatsAppChallenge(target, input),
    onSuccess: (value, options) => { if (options.companyId === companyId) { setPairing({ challenge: value, options }); setMessage(''); } },
    onError: (error, options) => { if (options.companyId === companyId) setMessage(error instanceof Error ? error.message : 'Não foi possível gerar o QR Code.'); },
  });
  const confirm = useMutation({
    mutationFn: (input: { companyId: string; challengeId: string }) => api.confirmWhatsAppLink(input.companyId, input.challengeId),
    onSuccess: async (_, input) => {
      await queryClient.invalidateQueries({ queryKey: ['whatsapp-link'] });
      if (input.companyId === companyId) { setPairing(null); setMessage('WhatsApp vinculado a esta empresa. Os demais vínculos foram preservados.'); }
    },
    onError: (error, input) => { if (input.companyId === companyId) setMessage(error instanceof Error ? error.message : 'Não foi possível confirmar o vínculo.'); },
  });
  const disconnect = useMutation({
    mutationFn: (target: string) => api.disconnectWhatsApp(target),
    onSuccess: async (_, target) => {
      await queryClient.invalidateQueries({ queryKey: ['whatsapp-link'] });
      if (target === companyId) { setMessage('Vínculo removido somente desta empresa.'); setPairing(null); }
    },
    onError: (error, target) => { if (target === companyId) setMessage(error instanceof Error ? error.message : 'Não foi possível desconectar.'); },
  });
  const logout = useMutation({ mutationFn: api.logout, onSuccess: () => { queryClient.clear(); window.location.assign('/nero'); } });
  const candidate = challengeStatus.data?.status === 'CANDIDATE';
  const expired = ['EXPIRED', 'CANCELED'].includes(challengeStatus.data?.status ?? '');

  return <WorkspaceLayout user={user} companies={companies.data} operationCompanyId={companyId} supportCompanyId={companyId || undefined} onLogout={() => logout.mutate()} loggingOut={logout.isPending} className="nilo-workspace">
    <main id="workspace-main" className="nilo-main" tabIndex={-1}>
      <h1 className="sr-only">Seu secretário no WhatsApp</h1>
      <section className="nilo-grid">
        <article className="nilo-card nilo-card--primary">
          <div className="nilo-card__heading"><span className="nilo-card__icon"><MessageCircle size={20} /></span><div><h2>Conexão com o Nero</h2><p>{companyId ? <>Empresa: <strong>{companyName}</strong>. O vínculo permanece até você removê-lo.</> : 'O vínculo do WhatsApp pertence a uma empresa. Escolha qual deseja gerenciar.'}</p></div></div>
          {!companyId ? companies.isPending ? <div className="nilo-loading"><LoaderCircle className="is-spinning" size={22} /> Carregando empresas...</div>
            : companies.isError ? <div className="nilo-unavailable" role="alert"><h3>Não foi possível carregar as empresas</h3><button className="button" type="button" onClick={() => companies.refetch()}>Tentar novamente</button></div>
            : <div className={blocked ? 'nilo-unavailable' : 'nilo-start'}>
              {blocked && <div role="alert"><AlertTriangle size={28} /><h3>Empresa indisponível para o Nero</h3><p>A empresa informada não existe ou você não tem acesso ao Nero nela. Nenhuma outra empresa foi escolhida no lugar dela.</p></div>}
              {!blocked && <div><Link2 size={30} /><h3>Escolha a empresa do vínculo</h3><p>Cada empresa tem o próprio vínculo com o WhatsApp. Abra a empresa para ver, vincular ou remover a conexão.</p></div>}
              <ul className="nilo-companies" aria-label="Empresas com acesso ao Nero">{eligible.map(item => <li key={item.id}><Link className="button" to={`/nero?empresa=${item.id}`}>{item.tradeName}</Link></li>)}</ul>
            </div>
          : status.isPending ? <div className="nilo-loading"><LoaderCircle className="is-spinning" size={22} /> Verificando integração...</div>
            : status.isError ? <div className="nilo-unavailable"><h3>Não foi possível verificar o vínculo</h3><p>{status.error instanceof Error ? status.error.message : 'Tente novamente.'}</p><button className="button" type="button" onClick={() => status.refetch()}>Tentar novamente</button></div>
            : !status.data?.configured ? <div className="nilo-unavailable"><Smartphone size={28} /><h3>WhatsApp ainda não configurado</h3><p>Entre em contato com o administrador para configurar a conexão com o Nero.</p></div>
            : status.data.linked ? <div className="nilo-connected"><span><CheckCircle2 size={24} /></span><div><h3>WhatsApp vinculado a {companyName}</h3><p>{phoneLabel(status.data.link?.phoneE164 ?? null)}</p><small>Este vínculo pertence a esta empresa.</small></div><div className="nilo-connected__actions"><button type="button" onClick={() => disconnect.mutate(companyId)} disabled={disconnect.isPending}><Unlink size={15} /> Desconectar nesta empresa</button></div></div>
            : challenge ? <div className="nilo-pairing">
              <div className="nilo-qr">{expired ? <p>Este QR Code expirou ou foi cancelado.</p> : <><span className="nilo-qr__hint"><Camera size={14} /> Aponte a câmera do celular aqui</span>{qrCode ? <img src={qrCode} alt={`QR Code para vincular seu WhatsApp à empresa ${companyName}`} /> : <LoaderCircle className="is-spinning" />}</>}</div>
              <div className="nilo-pairing__copy"><span className="nilo-step">01</span><h3>Leia o QR Code com o celular</h3><p>Vínculo com a empresa <strong>{companyName}</strong>.</p><ol className="nilo-howto"><li><b>1</b><span>Abra a <strong>câmera do celular</strong> {pairing?.options.mode === 'EXISTING_NUMBER' ? `que tem o WhatsApp ${phoneLabel(numbers.find((number) => number.id === pairing.options.linkId)?.phoneE164 ?? null)}` : 'que tem o WhatsApp que você vai usar com o Nero'}.</span></li><li><b>2</b><span>Aponte para o QR Code e <strong>toque no link</strong> que aparecer na tela.</span></li><li><b>3</b><span>O WhatsApp abre com a mensagem pronta. É só <strong>tocar em Enviar</strong>.</span></li></ol>{!expired && <p className="nilo-howto__alt">Já está no celular? <a href={challenge.waLink} target="_blank" rel="noreferrer">Abrir no WhatsApp <ExternalLink size={14} /></a></p>}<span className="nilo-step">02</span><h3>Confirme no GestãoNF</h3><p>{candidate ? `Mensagem recebida de ${phoneLabel(challengeStatus.data?.candidatePhoneE164 ?? null)}. Confira o número e confirme o vínculo.` : expired ? 'Gere outro QR Code para continuar.' : 'Aguardando a mensagem chegar pelo WhatsApp.'}</p><button className="button button--primary" type="button" disabled={!candidate || expired || confirm.isPending} onClick={() => confirm.mutate({ companyId: challengeCompany, challengeId: challenge.challengeId })}><ShieldCheck size={15} /> Confirmar este número</button><div className="nilo-pairing__actions"><button type="button" className="button" disabled={create.isPending} onClick={() => pairing && create.mutate(pairing.options)}>Gerar outro QR Code</button><button type="button" className="button" data-workspace-close onClick={() => setPairing(null)}>Voltar</button></div></div>
            </div> : <div className="nilo-start"><div><Link2 size={30} /><h3>Vincule seu WhatsApp a {companyName}</h3><p>Confirme o vínculo nesta empresa. Suas conexões com outras empresas serão preservadas.</p></div>
              {numbers.length > 0 && <fieldset className="nilo-number-options"><legend>{numbers.length > 1 ? 'Escolha um dos seus números verificados' : 'Seu número verificado'}</legend>{numbers.map((number) => <label className="nilo-number-option" key={number.id}><input type="radio" name="nero-number" value={number.id} checked={numberId === number.id} onChange={() => setSelectedNumber(number.id)} /><span>{phoneLabel(number.phoneE164)}</span></label>)}</fieldset>}
              <div className="nilo-start__actions">{numbers.length > 0 && <button className="button button--primary" type="button" disabled={create.isPending || !numberId} onClick={() => create.mutate({ companyId, mode: 'EXISTING_NUMBER', linkId: numberId })}><Link2 size={16} /> Vincular este número também</button>}<button className={`button${numbers.length ? '' : ' button--primary'}`} type="button" disabled={create.isPending} onClick={() => create.mutate({ companyId, mode: 'NEW_NUMBER' })}>{create.isPending ? <LoaderCircle className="is-spinning" size={16} /> : <Smartphone size={16} />}{numbers.length ? 'Vincular outro número' : 'Gerar QR Code'}</button></div>
            </div>}
          {message && <p className="nilo-message" role="status">{message}</p>}
          {!!undelivered.data?.length && <section className="nilo-undelivered" aria-label="Respostas não entregues">
            <header><AlertTriangle size={17} /><h3>{undelivered.data.length === 1 ? '1 resposta não foi entregue' : `${undelivered.data.length} respostas não foram entregues`} no WhatsApp</h3></header>
            <p>O WhatsApp recusou o envio. O conteúdo está abaixo para você não perder nada.</p>
            <ul>{undelivered.data.map((item) => <li key={item.id}><time dateTime={item.createdAt}>{new Date(item.createdAt).toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'short' })}</time><p>{item.body}</p></li>)}</ul>
          </section>}
        </article>
        <aside className="nilo-card nilo-card--guide"><span>COMO FUNCIONA</span><h2>Um vínculo para cada empresa</h2><ol><li><b>1</b><div><strong>Empresa do QR Code</strong><p>A confirmação vincula seu número somente à empresa exibida.</p></div></li><li><b>2</b><div><strong>Mesmo número ou outro</strong><p>Você pode reutilizar seu WhatsApp em outra empresa ou conectar um número diferente.</p></div></li><li><b>3</b><div><strong>Uma escolha por conversa</strong><p>Se o mesmo número tiver várias empresas, Nero pergunta qual usar no início da conversa. A escolha vale até a conversa ficar 1 hora parada ou você pedir outra empresa.</p></div></li></ol><div className="nilo-security"><ShieldCheck size={18} /><p>Abrir outra empresa nesta página não altera seus vínculos nem o pedido em andamento no WhatsApp.</p></div></aside>
      </section>
    </main>
  </WorkspaceLayout>;
}
