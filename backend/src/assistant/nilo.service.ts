import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { assistantRuns, integrationOutbox, neroMessages, users, whatsappInboxEvents, whatsappLinks, whatsappOutboundMessages, whatsappSessions } from '@gestaonf/database/schema';
import { and, asc, eq, gte, inArray, isNull, like, lte, or, sql } from 'drizzle-orm';
import { DatabaseService } from '../database/database.module.js';
import { LOCKED_COLLABORATOR_MESSAGE, LOCKED_OWNER_MESSAGE } from '../permissions/actor.js';
import { connectionToken, WhatsAppLinkService } from '../whatsapp/whatsapp-link.service.js';
import { WhatsAppOutboundService, type OutboundDocument } from '../whatsapp/whatsapp-outbound.service.js';
import { WhatsAppConnectionService, PROVIDER_DEACTIVATED } from '../whatsapp/whatsapp-connection.service.js';
import { isInboundExpired, inboundOriginAt, isResolvedInboxEvent, isWahaEvent, type ResolvedInboxEvent } from '../whatsapp/inbox-event.js';
import type { OutboundButton } from '../whatsapp/meta-cloud.client.js';
import { ActionService } from './actions/action.service.js';
import type { DecisionScope } from './actions/action.service.js';
import { actionButtons, parseActionButton } from './actions/action-summary.js';
import { describeCause } from './actions/error-translator.js';
import { DecisionClassifier, MAX_CLASSIFIED_REPLY } from './actions/decision-classifier.js';
import { burstDecision, burstQuote, storedQuote, storedWahaCommand, type StoredWahaCommand, type WahaVerb } from './actions/waha-action-command.js';
import { AgentOrchestrator, EMPTY_REPLY, type ScopedDocument } from './agent-orchestrator.service.js';
import { AUDIO_REPLIES, AudioTranscriptionService } from './audio/audio-transcription.service.js';
import { companyLabels, TurnScope, type CompanyOption } from './company-scope.js';
import { ConversationService, type Conversation, type NewMessage } from './conversation.service.js';
import type { Tx } from './db-types.js';
import { splitReply } from './documents/document-delivery.js';
import { isMediaEvent, MEDIA_REPLIES, ReceivedMediaService, type MediaRejection } from './media/received-media.service.js';
import { bold, buttonReplyId } from './nero-format.js';
import { NFSE_TEXT } from './nfse-texts.js';
import { NERO_RETENTION_DAYS } from './nero-retention.service.js';
import { NERO_PROMPT_VERSION } from './prompt.js';

type Event = ResolvedInboxEvent;
type Link = { id: string; userId: string; mode: string };
type MediaRefusal = { eventId: string; refusal: MediaRejection | null; reply?: string };
/** Fala de texto (ou áudio transcrito) da rajada, com o texto já aparado. */
type TextEvent = Event & { messageText: string };
type PendingAction = Awaited<ReturnType<ActionService['pendingAll']>>[number];
/** Horário e citação que valem para a rajada inteira (Spec Correções D3). */
type DecisionInbound = { occurredAt: Date; quote: string | null | undefined };

const OPT_OUT = /^(?:parar(?: todas as mensagens)?|desconectar(?: meu)? whatsapp)$/i;
const CONFIRM_TEXT = /^(?:sim|pode|confirmo|confirma|confirmar|pode (?:gravar|confirmar|lan[cç]ar|salvar))[.!]*$/i;
const CANCEL_TEXT = /^(?:cancela|cancelar|n[aã]o|deixa pra l[aá]|esquece)[.!]*$/i;
const LINK_ACK = /^(?:confirmado|confirmei|j[aá] confirmei|ok|pronto|feito)[.!]*$/i;
const replyKey = (eventId: string) => `nero:${eventId}`;
/** Voto de enquete antigo (a confirmação por enquete foi descontinuada): termina sem resposta. */
const LEGACY_POLL_VOTE = 'poll_vote';
const eventIds = (events: Event[]) => events.map((event) => event.id);

/** Uma proposta do turno e a chave lógica do seu resumo. */
type ProposalPresentation = { actionId: string; summary: string; company: { companyId: string; companyLinkId: string }; replyKey: string };
class ProposalReplyCheckError extends Error {}
/** A proposta deixou de estar pendente e válida antes de a resposta com a referência ser registrada. */
class ProposalUnavailableError extends Error {}

const TEXT = {
  unlinked: 'Este número ainda não está vinculado ao GestãoNF. Entre em Nero no sistema, gere o QR Code e envie a mensagem pronta.',
  optOut: 'Este número foi desconectado de todas as suas empresas. Para voltar a usar o Nero, vincule novamente pelo GestãoNF.',
  unsupported: 'Consigo entender texto, áudio, fotos e PDF. Pode mandar assim?',
  noCompany: 'Este número não possui uma empresa vinculada com acesso ativo. Entre em Nero no GestãoNF e vincule a empresa por QR Code.',
  noNeroAccess: 'Seu usuário não tem acesso ao Nero. Fale com o responsável pela conta.',
  pendingLink: 'Para concluir o vínculo, volte ao GestãoNF e confirme o número na tela do Nero.',
  disabled: 'O Nero está temporariamente indisponível. Tente novamente mais tarde ou use o GestãoNF.',
  failure: 'Não consegui concluir agora. Nada foi alterado. Tente novamente em alguns instantes.',
  revoked: 'O acesso a essa empresa foi removido. Me diga de novo o que precisa.',
  stale: 'Essa proposta não está mais disponível. Me diga de novo o que precisa.',
  expired: 'Essa proposta expirou. Quer que eu prepare de novo?',
  already: 'Isso já foi gravado. ✅',
  canceled: 'Cancelado. Nada foi gravado.',
  retry: 'Não consegui gravar agora e nada foi alterado. Toque em Confirmar de novo em instantes.',
  noPending: 'Não há nada aguardando confirmação.',
  // WAHA: a decisão é a resposta escrita ao resumo ("sim", "não", "mete bronca"...). Nunca enquete.
  retryWaha: 'Não consegui gravar agora e nada foi alterado. Responda sim de novo em instantes.',
  representProposal: 'Antes de gravar, confira a proposta que está valendo:',
  companyOptionGone: 'Essa opção não está mais disponível. Me diga o que precisa.',
  // D8: com mais de uma proposta aguardando, a decisão digitada só vale (no WAHA) citando a proposta.
  manyPendingWaha: 'Há mais de uma proposta aguardando. Para decidir, responda citando a mensagem da proposta (segure a mensagem e toque em Responder).',
  manyPendingMeta: 'Há mais de uma proposta aguardando. Para decidir, toque em Confirmar ou Cancelar em cada uma.',
  // Spec Correções D2a: rajada só do vocabulário, com verbos diferentes ("sim" + "não").
  conflictingReply: 'Não entendi se posso gravar. Confira a proposta que está valendo:',
};

/** Rótulo (D2) da empresa entre as elegíveis; nulo se ela não é uma delas. */
function labelOf(eligible: CompanyOption[], companyId: string) {
  return companyLabels(eligible).find((company) => company.companyId === companyId)?.label ?? null;
}

/** Empresa e vínculo da empresa entre as elegíveis, para marcar a saída. */
function refOf(eligible: CompanyOption[], companyId: string) {
  const found = eligible.find((company) => company.companyId === companyId);
  return found ? { companyId: found.companyId, companyLinkId: found.companyLinkId } : null;
}

/** Botão de escolha de empresa de antes do multiempresa (mensagens já enviadas): só recebe o aviso de que não vale mais. */
const LEGACY_COMPANY_BUTTON = 'nero:company:';

/** A única empresa elegível do turno, se houver só uma (D15). Só nesse caso o arquivo é guardado na chegada (D10). */
function soleCompany(eligible: CompanyOption[]) { return eligible.length === 1 ? eligible[0] : null; }

/** D15: com uma única empresa elegível (escopo de um vínculo), toda saída de texto leva essa empresa; com várias, nenhuma por padrão. */
function soleCompanyOf(conversation: Conversation) {
  if (conversation.companyScope?.length !== 1 || !conversation.companyId || !conversation.companyLinkId) return null;
  return { companyId: conversation.companyId, companyLinkId: conversation.companyLinkId };
}

@Injectable()
export class NiloService {
  private readonly logger = new Logger(NiloService.name);
  /** Eventos que já receberam alguma resposta nesta execução: um erro posterior não deve mandar o aviso de falha por cima. */
  private readonly replied = new Set<string>();

  constructor(
    @Inject(DatabaseService) private readonly database: DatabaseService,
    @Inject(WhatsAppLinkService) private readonly links: WhatsAppLinkService,
    @Inject(WhatsAppOutboundService) private readonly outbound: WhatsAppOutboundService,
    @Inject(WhatsAppConnectionService) private readonly connections: WhatsAppConnectionService,
    @Inject(ConversationService) private readonly conversations: ConversationService,
    @Inject(ActionService) private readonly actions: ActionService,
    @Inject(AgentOrchestrator) private readonly orchestrator: AgentOrchestrator,
    @Inject(AudioTranscriptionService) private readonly audio: AudioTranscriptionService,
    @Inject(ReceivedMediaService) private readonly media: ReceivedMediaService,
    /** Segunda camada da resposta escrita a uma proposta. Ausente (alguns testes): só a lista fixa decide. */
    @Optional() @Inject(DecisionClassifier) private readonly decisions?: DecisionClassifier,
  ) {}

  /** `jobActivationId` é a geração do payload do outbox. Quando informada, precisa coincidir com a da entrada. */
  async processInboxEvent(eventId: string, jobActivationId?: string | null) {
    const [event] = await this.database.db.select().from(whatsappInboxEvents).where(eq(whatsappInboxEvents.id, eventId)).limit(1);
    if (!event || event.processedAt) return;
    // Sem remetente comprovado a entrada não chega ao lock nem ao Nero.
    if (!isResolvedInboxEvent(event)) return;
    // Entrada WAHA velha (queda longa): termina sem resposta, antes do lock e do modelo.
    if (isInboundExpired(event)) return this.finish([event.id], 'INBOUND_EXPIRED');
    // Entrada de outra geração (ou de conexão desativada) não gera efeito, mesmo se o connectionId voltou a ser ativo.
    const generation = jobActivationId !== undefined && jobActivationId !== event.activationId ? 'STALE' : await this.connections.generation(event.connectionId, event.activationId);
    if (generation === 'STALE') return this.finish([event.id], PROVIDER_DEACTIVATED);
    if (generation === 'UNAVAILABLE') throw new Error('Canal do WhatsApp fora da seleção deste processo');
    // Mensagens de um mesmo remetente são processadas em ordem, mesmo com vários workers.
    await this.database.db.transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${event.connectionId + ':' + event.senderId}, 0))`);
      await this.processLockedEvent(eventId);
    });
  }

  private async finish(eventIds: string[], error?: string, executor: Pick<Tx, 'update'> = this.database.db) {
    await executor.update(whatsappInboxEvents).set({
      processedAt: new Date(),
      processingError: error === undefined ? null : sql`CASE WHEN ${whatsappInboxEvents.redactedAt} IS NULL THEN ${error} END`,
    }).where(and(inArray(whatsappInboxEvents.id, eventIds), isNull(whatsappInboxEvents.processedAt)));
  }

  /** Consulta sob o lock do remetente, antes de efeitos do modelo ou de uma nova proposta. */
  private async hasPrimaryReply(eventId: string) {
    const key = replyKey(eventId);
    // Respostas de uma troca gravadas antes da chave comum usavam o sufixo :2.
    const [reply] = await this.database.db.select({ id: whatsappOutboundMessages.id }).from(whatsappOutboundMessages)
      .where(inArray(whatsappOutboundMessages.logicalKey, [key, `${key}:2`])).limit(1);
    return Boolean(reply);
  }

  private async settledInboxEvent(eventId: string) {
    // A transação de saída atualiza o evento. O lock espera um eventual COMMIT ainda em curso.
    const [event] = await this.database.db.select({ processedAt: whatsappInboxEvents.processedAt }).from(whatsappInboxEvents)
      .where(eq(whatsappInboxEvents.id, eventId)).for('share');
    if (!event) throw new Error('Evento indisponível para verificar a resposta');
    return event;
  }

  /** A transação de saída pode ter sido confirmada mesmo quando a conexão perdeu a resposta do COMMIT. */
  private async hasProposalReply(event: Event, conversationId: string, actionId: string, keys: { reply: string }) {
    const eventId = event.id;
    try {
      await this.settledInboxEvent(eventId);
      if (isWahaEvent(event)) {
        // WAHA: a proposta é o resumo em texto, ligado à ação, à conversa e à outbox (mesma referência interna).
        const [row] = await this.database.db.select({ id: whatsappOutboundMessages.id }).from(whatsappOutboundMessages)
          .innerJoin(integrationOutbox, and(eq(integrationOutbox.aggregateId, whatsappOutboundMessages.id), eq(integrationOutbox.topic, 'whatsapp.outbound'),
            sql`${integrationOutbox.payload}->>'assistantActionId' = ${actionId}`))
          .where(and(eq(whatsappOutboundMessages.logicalKey, keys.reply), eq(whatsappOutboundMessages.conversationId, conversationId),
            eq(whatsappOutboundMessages.assistantActionId, actionId), eq(whatsappOutboundMessages.messageType, 'TEXT'))).limit(1);
        return Boolean(row);
      }
      const [reply] = await this.database.db.select({ interactive: whatsappOutboundMessages.interactive }).from(whatsappOutboundMessages)
        .innerJoin(integrationOutbox, and(eq(integrationOutbox.aggregateId, whatsappOutboundMessages.id), eq(integrationOutbox.topic, 'whatsapp.outbound')))
        .where(and(eq(whatsappOutboundMessages.logicalKey, keys.reply), eq(whatsappOutboundMessages.conversationId, conversationId),
          eq(whatsappOutboundMessages.messageType, 'INTERACTIVE'))).limit(1);
      return reply?.interactive?.buttons.some((button) => {
        const parsed = parseActionButton(button.id);
        return parsed?.verb === 'confirm' && parsed.actionId === actionId;
      }) ?? false;
    } catch (error) {
      throw new ProposalReplyCheckError('Não foi possível verificar a saída da proposta', { cause: error });
    }
  }

  private async plain(event: Event, body: string, key: string, linkId?: string) {
    await this.outbound.enqueueText({ connectionId: event.connectionId, recipientId: event.senderId, chatId: event.chatId, originAt: inboundOriginAt(event), activationId: event.activationId, linkId: linkId ?? null, logicalKey: `${key}:${event.id}`, body });
    this.replied.add(event.id);
  }

  /** Enfileira a resposta e os documentos e registra a fala do Nero na mesma transação. */
  private async say(event: Event, link: Link, conversation: Conversation, body: string, key: string,
    options: { buttons?: OutboundButton[]; memory?: string; itemRefusal?: boolean; refusalEvents?: string[]; documents?: ScopedDocument[]; finishEvents?: string[]; closeTopic?: boolean;
      /** Empresa da saída de texto (Spec D11): a do turno quando ele usou exatamente uma; senão nenhuma. Sem informar, vale a regra da D15: com uma única empresa elegível, a dela. A proposta e o documento levam a sua. */
      company?: { companyId: string; companyLinkId: string } | null;
      /** WAHA: o resumo da proposta, que já pergunta se pode gravar; o usuário responde escrevendo. */
      proposal?: { actionId: string };
      /** Todas as propostas do turno, apresentadas em sequência no mesmo commit (Spec D7): resumo em texto (WAHA) ou resumo com botões (Meta). */
      proposals?: ProposalPresentation[] } = {}) {
    const company = options.company !== undefined ? options.company : soleCompanyOf(conversation);
    await this.database.db.transaction(async (tx) => {
      const input = {
        connectionId: event.connectionId, recipientId: event.senderId, chatId: event.chatId, originAt: inboundOriginAt(event), activationId: event.activationId, linkId: link.id, conversationId: conversation.id,
        companyId: company?.companyId ?? null, companyLinkId: company?.companyLinkId ?? null,
        logicalKey: key, body,
      };
      // A legenda não segue na referência: ela só vale para a saída, que ganha o corpo próprio.
      const asDocument = ({ title: _title, companyId: _company, companyLinkId: _companyLink, ...document }: ScopedDocument): OutboundDocument => document;
      const ofDocument = (document: ScopedDocument) => ({ companyId: document.companyId, companyLinkId: document.companyLinkId });
      if (options.proposals?.length) {
        // Todas as propostas do turno no mesmo commit (tudo ou nada). Cada saída segue a anterior, para a ordem de entrega.
        const waha = isWahaEvent(event);
        let predecessorLogicalKey: string | undefined;
        for (const item of options.proposals) {
          if (!await this.actions.holdPending(tx, item.actionId)) throw new ProposalUnavailableError('A proposta não está mais pendente');
          const base = { ...input, ...item.company, logicalKey: item.replyKey, body: item.summary, predecessorLogicalKey };
          const outboundMessageId = waha
            ? await this.outbound.enqueueText({ ...base, assistantActionId: item.actionId }, tx)
            : await this.outbound.enqueueInteractive({ ...base, buttons: actionButtons(item.actionId) }, tx);
          if (!outboundMessageId) continue;
          predecessorLogicalKey = item.replyKey;
          await this.conversations.append(conversation.id, [{ role: 'ASSISTANT', content: item.summary, source: 'SYSTEM', outboundMessageId }], tx);
        }
        // Os documentos seguem separados, depois da última proposta.
        for (const [index, item] of (options.documents ?? []).entries()) {
          const logicalKey = `nero-doc:${event.id}:${index + 1}`;
          await this.outbound.enqueueDocument({ ...input, ...ofDocument(item), logicalKey, body: item.title, document: asDocument(item), predecessorLogicalKey }, tx);
          predecessorLogicalKey = logicalKey;
        }
      } else {
        // A proposta WAHA é sempre uma mensagem de texto própria (os documentos seguem separados), como a Meta com botões.
        const { captioned, separate } = splitReply(body, options.documents ?? [], Boolean(options.buttons) || Boolean(options.proposal));
        // A proposta precisa seguir pendente e válida até o commit da saída que a apresenta (a confirmação trava a linha para atualizar).
        if (options.proposal && !await this.actions.holdPending(tx, options.proposal.actionId)) throw new ProposalUnavailableError('A proposta não está mais pendente');
        const outboundMessageId = options.buttons
          ? await this.outbound.enqueueInteractive({ ...input, buttons: options.buttons }, tx)
          : captioned
            ? await this.outbound.enqueueDocument({ ...input, ...ofDocument(captioned), document: asDocument(captioned) }, tx)
            : options.proposal
              ? await this.outbound.enqueueText({ ...input, assistantActionId: options.proposal.actionId }, tx)
              : await this.outbound.enqueueText(input, tx);
        if (outboundMessageId) {
          let predecessorLogicalKey = key;
          for (const [index, item] of separate.entries()) {
            const logicalKey = `nero-doc:${event.id}:${index + 1}`;
            await this.outbound.enqueueDocument({ ...input, ...ofDocument(item), logicalKey, body: item.title, document: asDocument(item), predecessorLogicalKey }, tx);
            predecessorLogicalKey = logicalKey;
          }
          await this.conversations.append(conversation.id, [{ role: 'ASSISTANT', content: options.memory ?? body, source: 'SYSTEM', outboundMessageId }], tx);
        }
        if (options.refusalEvents?.length) {
          const [persisted] = outboundMessageId ? [{ id: outboundMessageId }] : await tx.select({ id: whatsappOutboundMessages.id })
            .from(whatsappOutboundMessages).where(eq(whatsappOutboundMessages.logicalKey, key)).limit(1);
          if (!persisted) throw new Error('Recusa de mídia sem saída persistida');
          // Os itens suprimidos pelo mesmo motivo ficam ligados à mesma recusa no mesmo commit.
          await this.conversations.append(conversation.id, options.refusalEvents.map((inboxEventId) => ({
            role: 'TOOL', source: 'SYSTEM', content: `Arquivo não foi guardado: ${body}`, inboxEventId, outboundMessageId: persisted.id,
          })), tx);
        }
      }
      const now = new Date();
      await this.conversations.touch(conversation.id, now, tx);
      if (options.closeTopic) await this.conversations.close(conversation.id, 'NEW_TOPIC', now, tx);
      // A rajada inteira precisa sair da inbox junto com a resposta, inclusive se outro evento chegar antes do retry.
      if (options.finishEvents) await this.finish(options.finishEvents, undefined, tx);
    });
    // A recusa responde só ao item. A rajada ainda pode precisar de resposta.
    if (!options.itemRefusal) this.replied.add(event.id);
  }

  private async activeLink(event: Event): Promise<Link | null> {
    const [link] = await this.database.db.select({ id: whatsappLinks.id, userId: whatsappLinks.userId, mode: whatsappSessions.mode })
      .from(whatsappLinks).innerJoin(whatsappSessions, eq(whatsappSessions.linkId, whatsappLinks.id)).innerJoin(users, eq(users.id, whatsappLinks.userId))
      .where(and(eq(whatsappLinks.connectionId, event.connectionId), eq(whatsappLinks.senderId, event.senderId), eq(whatsappLinks.status, 'ACTIVE'), eq(users.status, 'ACTIVE'))).limit(1);
    return link ?? null;
  }

  /** Mensagens ainda não processadas do mesmo remetente formam um único turno (rajada). */
  private async collectBurst(event: Event) {
    const rows = await this.database.db.select().from(whatsappInboxEvents)
      .where(and(
        eq(whatsappInboxEvents.connectionId, event.connectionId), eq(whatsappInboxEvents.senderId, event.senderId), eq(whatsappInboxEvents.senderResolution, 'RESOLVED'),
        event.activationId === null ? isNull(whatsappInboxEvents.activationId) : eq(whatsappInboxEvents.activationId, event.activationId),
        inArray(whatsappInboxEvents.messageType, ['text', 'audio', 'image', 'document']), isNull(whatsappInboxEvents.processedAt),
        isNull(whatsappInboxEvents.redactedAt), or(eq(whatsappInboxEvents.id, event.id), lte(whatsappInboxEvents.receivedAt, new Date())),
      ))
      .orderBy(asc(whatsappInboxEvents.receivedAt), asc(whatsappInboxEvents.id));
    const resolved = rows.filter(isResolvedInboxEvent);
    // Entrada pendente que já passou da janela (queda longa) não entra no turno de uma mensagem nova: termina sem resposta.
    const expired = resolved.filter((row) => row.id !== event.id && isInboundExpired(row));
    if (expired.length) await this.finish(expired.map((row) => row.id), 'INBOUND_EXPIRED');
    const expiredIds = new Set(expired.map((row) => row.id));
    return resolved.filter((row) => !expiredIds.has(row.id)).filter((row) => row.id === event.id || row.messageType === 'audio' || isMediaEvent(row)
      || (row.messageText?.trim() && !connectionToken(row.messageText) && !OPT_OUT.test(row.messageText.trim()) && !this.isWahaControl(row)));
  }

  /**
   * Decisão WAHA com turno próprio, que nunca entra no texto entregue ao modelo: comando com código (de propostas antigas).
   * A resposta escrita (ex.: "sim", "mete bronca") não é controle: segue para a rajada, o que garante que ela só decide
   * quando está sozinha nela.
   */
  private isWahaControl(event: Event) {
    if (!isWahaEvent(event) || isMediaEvent(event)) return false;
    return event.messageType === 'text' && storedWahaCommand(event.payload) !== null;
  }

  /** Transcreve os áudios do lote. Recusas recebem resposta própria e saem do turno; os textos seguem. */
  private async transcribeBatch(batch: Event[], link: Link, conversation: Conversation) {
    const ready: Event[] = [];
    for (const item of batch) {
      if (isMediaEvent(item)) { if (this.orchestrator.enabled()) ready.push(item); continue; }
      if (item.messageType !== 'audio') { ready.push(item); continue; }
      if (!this.orchestrator.enabled()) continue;
      // Retentativa de um áudio que já foi recusado (ou ficou vazio): ele já recebeu resposta, só sai do turno.
      if (item.transcriptionStatus && item.transcriptionStatus !== 'DONE') continue;
      const outcome = await this.audio.transcribe(item);
      if (outcome.ok) ready.push({ ...item, messageText: outcome.text });
      else if (outcome.reason !== 'REDACTED') await this.say(item, link, conversation, AUDIO_REPLIES[outcome.reason], `nero-audio:${item.id}`, { itemRefusal: true });
    }
    return ready;
  }

  private async processLockedEvent(eventId: string) {
    const [event] = await this.database.db.select().from(whatsappInboxEvents).where(eq(whatsappInboxEvents.id, eventId)).limit(1);
    if (!event || event.processedAt || !isResolvedInboxEvent(event)) return;
    if (event.redactedAt) return this.finish([event.id]);
    if (event.messageType === LEGACY_POLL_VOTE) return this.finish([event.id], 'POLL_DISCONTINUED');
    if (await this.hasPrimaryReply(event.id)) return this.finish([event.id]);
    let batchIds = [event.id];
    try {
      const isAudio = event.messageType === 'audio';
      // Áudio e legenda não viram token de vínculo, desconexão ou confirmação de vínculo.
      const text = isAudio || isMediaEvent(event) ? '' : event.messageText?.trim() ?? '';
      const token = text ? connectionToken(text) : null;
      const optOut = OPT_OUT.test(text);
      const linkAck = LINK_ACK.test(text);
      // WAHA: comando exato (gravado na entrada como verbo + hash). Só texto direto.
      const wahaControl = this.isWahaControl(event);
      const command = wahaControl ? storedWahaCommand(event.payload) : null;
      const controlBatch = token || optOut || linkAck ? await this.collectBurst(event) : null;
      const canUseControl = !controlBatch?.some(isMediaEvent);
      // Um remetente conhecido pode provar outra empresa; token de QR nunca vai para a IA.
      if (token && canUseControl) {
        // WAHA (com `chatId`): telefone canônico com `+` e chat declarado como prova do candidato. Meta mantém o formato atual.
        const challenge = await this.links.captureCandidate(event.connectionId, event.senderId, event.chatId ? `+${event.senderId}` : event.senderId, text, event.chatId);
        if (challenge) { await this.plain(event, challenge.message, 'link'); await this.finish(batchIds); return; }
      }
      const link = await this.activeLink(event);
      if (!link) {
        // Número novo que acabou de ler o QR: a orientação certa é confirmar na web, não "vincular".
        const waitingWeb = linkAck && canUseControl && !buttonReplyId(event.payload) && await this.links.hasPendingCandidate(event.connectionId, event.senderId);
        if (text) await this.plain(event, waitingWeb ? TEXT.pendingLink : TEXT.unlinked, waitingWeb ? 'link-pending' : 'link');
        await this.finish(batchIds); return;
      }
      if (link.mode === 'PAUSED') { await this.finish(batchIds); return; }
      if (optOut && canUseControl) {
        await this.links.disconnectNumber(link.id, link.userId);
        await this.plain(event, TEXT.optOut, 'opt-out'); await this.finish(batchIds); return;
      }
      const buttonId = buttonReplyId(event.payload);
      if (linkAck && canUseControl && !buttonId && await this.links.hasPendingCandidate(event.connectionId, event.senderId)) {
        await this.plain(event, TEXT.pendingLink, 'link-pending', link.id); await this.finish(batchIds); return;
      }
      if (!buttonId && !isAudio && !isMediaEvent(event) && !wahaControl && (event.messageType !== 'text' || !text)) { await this.plain(event, TEXT.unsupported, 'unsupported', link.id); await this.finish(batchIds); return; }
      const eligible: CompanyOption[] = await this.links.eligibleCompanies(link.id, link.userId);
      if (!eligible.length) {
        // RN-25: usuário travado recebe a orientação fixa, sem chamar o modelo.
        const locked = await this.links.lockedAudience(link.id, link.userId);
        if (locked) {
          await this.plain(event, locked === 'OWNER' ? LOCKED_OWNER_MESSAGE : LOCKED_COLLABORATOR_MESSAGE, 'billing-locked', link.id);
          await this.finish(batchIds); return;
        }
        const linked = await this.links.hasLinkedCompanies(link.id, link.userId);
        await this.plain(event, linked ? TEXT.noNeroAccess : TEXT.noCompany, linked ? 'no-nero-access' : 'no-company', link.id);
        await this.finish(batchIds); return;
      }
      const conversation = await this.conversations.resumeOrOpen(link, eligible, new Date());
      if (command) await this.handleWahaCommand(event, link, conversation, eligible, command);
      else if (buttonId) await this.handleButton(event, link, conversation, eligible, buttonId);
      else {
        const batch = controlBatch ?? await this.collectBurst(event);
        batchIds = [...new Set([event.id, ...eventIds(batch)])];
        const ready = await this.transcribeBatch(token ? batch.filter((item) => item.id !== event.id) : batch, link, conversation);
        if (ready.length) await this.handleTurn(ready, link, conversation, eligible, batchIds);
        else if (batch.length && !this.orchestrator.enabled()) await this.say(event, link, conversation, TEXT.disabled, replyKey(event.id), { finishEvents: batchIds });
      }
      await this.database.db.update(whatsappSessions).set({ lastInboundAt: event.receivedAt, updatedAt: new Date() }).where(eq(whatsappSessions.linkId, link.id));
      await this.finish(batchIds);
    } catch (error) {
      // Sem confirmação da saída, deixe o job tentar de novo e mantenha os botões disponíveis.
      if (error instanceof ProposalReplyCheckError) throw error;
      // O commit pode ter gravado a resposta sem que o worker tenha recebido a confirmação.
      if ((await this.settledInboxEvent(event.id)).processedAt) return;
      const message = error instanceof Error ? error.message : 'Erro desconhecido';
      await this.database.db.update(assistantRuns).set({
        status: 'FAILED',
        errorMessage: sql`CASE WHEN ${assistantRuns.redactedAt} IS NULL THEN ${message} END`,
        finishedAt: new Date(),
      }).where(inArray(assistantRuns.inboxEventId, batchIds));
      // Se o usuário já recebeu uma resposta neste evento, só registramos o erro.
      if (!batchIds.some((id) => this.replied.has(id))) await this.plain(event, TEXT.failure, 'nilo-error');
      await this.finish(batchIds, message);
    } finally {
      for (const id of batchIds) this.replied.delete(id);
    }
  }

  private async currentTurnEvents(ids: string[], tx?: Tx, lock: 'share' | 'update' = 'share') {
    const cutoff = new Date(Date.now() - NERO_RETENTION_DAYS * 86_400_000);
    const query = (tx ?? this.database.db).select().from(whatsappInboxEvents)
      .where(and(
        inArray(whatsappInboxEvents.id, ids),
        isNull(whatsappInboxEvents.redactedAt), gte(whatsappInboxEvents.receivedAt, cutoff),
      )).orderBy(asc(whatsappInboxEvents.receivedAt), asc(whatsappInboxEvents.id));
    const rows = await (tx ? query.for(lock) : query);
    return rows.filter(isResolvedInboxEvent);
  }

  private async currentTextEvents(batch: Event[], tx?: Tx): Promise<TextEvent[]> {
    return (await this.currentTurnEvents(eventIds(batch), tx)).flatMap((row) => {
      const messageText = row.messageText?.trim();
      return messageText ? [{ ...row, messageText }] : [];
    });
  }

  /** Mantém as origens disponíveis até gravar o histórico, sem segurar locks durante o turno do modelo. */
  private async appendTurn(conversationId: string, batch: Event[]) {
    return this.database.db.transaction(async (tx) => {
      const current = await this.currentTextEvents(batch, tx);
      const last = current.at(-1);
      if (!last) return null;
      await this.conversations.append(conversationId, current.map((item) => ({
        role: 'USER', content: item.messageText, source: item.messageType === 'audio' ? 'AUDIO' : 'TEXT', inboxEventId: item.id,
      })), tx);
      return last;
    });
  }

  private async handleTurn(batch: Event[], link: Link, conversation: Conversation, eligible: CompanyOption[], batchIds: string[]) {
    // A rajada originalmente mista não aciona comandos, mesmo se a mídia for removida pela retenção.
    if (batch.some(isMediaEvent)) return this.handleMediaTurn(batch, link, conversation, eligible, batchIds);
    const current = await this.currentTextEvents(batch);
    const last = current.at(-1);
    if (!last) return;
    const texts = current.map((item) => item.messageText);

    const pendings = await this.actions.pendingAll(conversation.id);
    // Com uma só pendente valem as regras de sempre; com várias, a resposta digitada não decide nada (Spec D8).
    const pending = pendings.length === 1 ? pendings[0] : null;
    // Meta: "sim"/"cancelar" pela regra antiga. WAHA: resposta escrita tratada logo abaixo (lista fixa e classificador).
    const legacyText = !isWahaEvent(last);
    // "sim"/"cancelar" digitados só valem quando a última fala do Nero é a própria proposta pendente.
    const answersProposal = pending && legacyText ? await this.lastSpeechIs(conversation.id, pending.summaryText) : false;
    if (legacyText && pendings.length > 1 && texts.length === 1 && (CONFIRM_TEXT.test(texts[0]) || CANCEL_TEXT.test(texts[0]))
      && await this.lastSpeechIs(conversation.id, pendings[pendings.length - 1].summaryText)) {
      return this.refuseManyPending(last, link, conversation, pendings.length);
    }
    if (legacyText && texts.length === 1 && CONFIRM_TEXT.test(texts[0])) {
      if (pending && answersProposal) return this.confirmAction(last, link, conversation, eligible, pending.id, batchIds);
      if (!pendings.length) {
        // Proposta que venceu: "sim" digitado logo depois dela recebe o aviso de expiração, não vai ao modelo.
        const latest = await this.actions.latest(conversation.id);
        if (latest?.status === 'EXPIRED' && await this.lastSpeechIs(conversation.id, latest.summaryText)) return this.say(last, link, conversation, TEXT.expired, `nero:${last.id}`);
        if (/^(?:confirmo|confirma|confirmar)[.!]*$/i.test(texts[0])) return this.say(last, link, conversation, TEXT.noPending, `nero:${last.id}`);
      }
    }
    if (legacyText && pending && answersProposal && texts.length === 1 && CANCEL_TEXT.test(texts[0])) return this.cancelAction(last, link, conversation, eligible, pending.id);
    // WAHA: a rajada inteira é a resposta à proposta (Spec Correções D1 a D3); sem pendente, o eco da decisão responde sem modelo (D9).
    if (isWahaEvent(last)) {
      const handled = pendings.length
        ? await this.routeWahaReply(current, link, conversation, eligible, pendings, batchIds)
        : await this.echoDecision(current, link, conversation, eligible);
      if (handled) return;
    }
    const saved = await this.appendTurn(conversation.id, current);
    if (saved) return this.respond(saved, link, conversation, eligible, batchIds);
  }

  /** Registra mídia e falas da rajada juntas, revalidando as origens antes de gravar. */
  private async handleMediaTurn(batch: Event[], link: Link, conversation: Conversation, eligible: CompanyOption[], batchIds: string[]) {
    const { current, registered } = await this.database.db.transaction(async (tx) => {
      const current = await this.currentTurnEvents(eventIds(batch), tx, 'update');
      const registered = new Map((await this.media.register(tx, conversation.id, current.filter(isMediaEvent)))
        .map((outcome) => [outcome.eventId, outcome]));
      await this.conversations.append(conversation.id, current.flatMap((item): NewMessage[] => {
        if (isMediaEvent(item)) return registered.get(item.id)?.messages ?? [];
        return item.messageText?.trim()
          ? [{ role: 'USER', source: item.messageType === 'audio' ? 'AUDIO' : 'TEXT', content: item.messageText, inboxEventId: item.id }]
          : [];
      }), tx);
      return { current, registered };
    });

    await this.refuseMedia(link, conversation, [...registered.values()]);
    const fresh = await this.currentTurnEvents(eventIds(current));
    const last = fresh.at(-1);
    if (!last) return;
    const hasText = (events: Event[]) => events.some((item) => isMediaEvent(item)
      ? registered.get(item.id)?.hasCaption
      : Boolean(item.messageText?.trim()));
    // Com uma só empresa a mídia da rajada é guardada na chegada. Com várias ela fica pendente até a confirmação de uma
    // proposta de anexo e o modelo pergunta de qual empresa é (D10).
    await this.storeMedia(link, conversation, eligible, eventIds(fresh.filter(isMediaEvent)));
    // O download pode demorar. Não use uma origem que venceu ou foi redigida nesse intervalo.
    const afterStore = await this.currentTurnEvents(eventIds(fresh));
    const anchor = afterStore.at(-1);
    if (!anchor) return;
    // Uma só empresa: o arquivo precisa ter sido guardado (uma recusa já recebeu a resposta própria). Várias: basta o arquivo registrado sem recusa (RN6).
    const mediaIds = eventIds(afterStore.filter(isMediaEvent));
    const accepted = soleCompany(eligible)
      ? await this.hasStoredMedia(link, conversation, eligible, mediaIds)
      : afterStore.some((item) => isMediaEvent(item) && registered.get(item.id)?.refusal === null);
    if (hasText(afterStore) || accepted) await this.respond(anchor, link, conversation, eligible, batchIds);
  }

  private mediaContext(link: Link, company: CompanyOption) {
    return { companyId: company.companyId, companyLinkId: company.companyLinkId, userId: link.userId };
  }

  private async storeMedia(link: Link, conversation: Conversation, eligible: CompanyOption[], eventIdsOfBurst: string[]) {
    const company = soleCompany(eligible);
    if (conversation.status !== 'ACTIVE' || !company || !this.orchestrator.enabled()) return;
    const outcomes = await this.media.storePending(conversation.id, this.mediaContext(link, company), { eventIds: eventIdsOfBurst });
    await this.conversations.append(conversation.id, outcomes.filter((outcome) => outcome.refusal === null).map((outcome) => ({
      role: 'TOOL', content: outcome.memory, source: 'SYSTEM', inboxEventId: outcome.eventId,
    })));
    await this.refuseMedia(link, conversation, outcomes);
  }

  private async hasStoredMedia(link: Link, conversation: Conversation, eligible: CompanyOption[], ids?: string[]) {
    const company = soleCompany(eligible);
    if (conversation.status !== 'ACTIVE' || !company) return false;
    return this.media.hasStored(conversation.id, this.mediaContext(link, company), ids);
  }

  /** Uma recusa de cada motivo por turno. Origens redigidas ou vencidas não geram nova saída. */
  private async refuseMedia(link: Link, conversation: Conversation, outcomes: MediaRefusal[]) {
    const reasons = new Map(outcomes.flatMap((outcome) => outcome.refusal ? [[outcome.eventId, outcome]] : []));
    if (!reasons.size) return;
    const events = await this.currentTurnEvents([...reasons.keys()]);
    const covered = await this.database.db.select({ eventId: neroMessages.inboxEventId }).from(neroMessages)
      .innerJoin(whatsappOutboundMessages, eq(whatsappOutboundMessages.id, neroMessages.outboundMessageId))
      .where(and(eq(neroMessages.conversationId, conversation.id), inArray(neroMessages.inboxEventId, events.map((event) => event.id)),
        like(whatsappOutboundMessages.logicalKey, 'nero-media:%')));
    const acknowledged = new Set(covered.map((entry) => entry.eventId));
    const sent = new Set<MediaRejection>();
    for (const event of events) {
      const outcome = reasons.get(event.id);
      const reason = outcome?.refusal;
      if (!reason || sent.has(reason) || acknowledged.has(event.id)) continue;
      const sameReason = events.filter((item) => !acknowledged.has(item.id) && reasons.get(item.id)?.refusal === reason).map((item) => item.id);
      await this.say(event, link, conversation, outcome.reply ?? MEDIA_REPLIES[reason], `nero-media:${event.id}`, { itemRefusal: true, refusalEvents: sameReason });
      sent.add(reason);
    }
  }

  private async handleButton(event: Event, link: Link, conversation: Conversation, eligible: CompanyOption[], buttonId: string) {
    // A escolha de empresa por botão deixou de existir (a conversa não trava mais numa empresa).
    if (buttonId.startsWith(LEGACY_COMPANY_BUTTON)) return this.say(event, link, conversation, TEXT.companyOptionGone, `nero:${event.id}`);
    const parsed = parseActionButton(buttonId);
    if (!parsed || conversation.status !== 'ACTIVE') return this.say(event, link, conversation, TEXT.stale, `nero:${event.id}`);
    if (parsed.verb === 'confirm') return this.confirmAction(event, link, conversation, eligible, parsed.actionId, [event.id]);
    if (parsed.verb === 'cancel') return this.cancelAction(event, link, conversation, eligible, parsed.actionId);
    // Corrigir só vale para uma proposta ainda pendente e de empresa elegível; só ela é substituída antes de o modelo preparar outra.
    const target = (await this.actions.pendingAll(conversation.id)).find((action) => action.id === parsed.actionId);
    const label = target ? labelOf(eligible, target.companyId) : null;
    if (!target || !label) return this.say(event, link, conversation, TEXT.stale, `nero:${event.id}`);
    await this.actions.supersede(parsed.actionId, conversation.id, link.userId);
    await this.conversations.append(conversation.id, [{ role: 'USER', content: 'Quero corrigir a proposta.', source: 'BUTTON', inboxEventId: event.id }]);
    return this.respond(event, link, conversation, eligible, [event.id], `O usuário tocou em Corrigir na proposta da ${label}. Pergunte o que ele quer mudar e depois prepare uma nova proposta completa.`);
  }

  /** A última fala do Nero (ignorando registros de ferramenta) é exatamente `text`? */
  private async lastSpeechIs(conversationId: string, text: string | null) {
    if (!text) return false;
    const last = (await this.conversations.history(conversationId)).filter((item) => item.role !== 'TOOL').at(-1);
    return last?.role === 'ASSISTANT' && last.content === text.trim();
  }

  /** Modelo e versão do prompt, para rastrear o comportamento; a coluna aceita 80 caracteres. */
  private runModel() {
    const version = `@${NERO_PROMPT_VERSION}`;
    return `${this.orchestrator.modelName.slice(0, 80 - version.length)}${version}`;
  }

  /** A execução tem empresa só quando há uma empresa elegível; com várias, a trilha por empresa fica em assistant_actions (Spec D12). */
  private async startRun(event: Event, link: Link, eligible: CompanyOption[]) {
    const company = eligible.length === 1 ? eligible[0] : null;
    const [created] = await this.database.db.insert(assistantRuns).values({
      inboxEventId: event.id, linkId: link.id, companyId: company?.companyId ?? null, companyLinkId: company?.companyLinkId ?? null, userId: link.userId, model: this.runModel(),
    }).onConflictDoUpdate({ target: assistantRuns.inboxEventId, set: { companyId: company?.companyId ?? null, companyLinkId: company?.companyLinkId ?? null, status: 'RUNNING' } }).returning({ id: assistantRuns.id });
    return created.id;
  }

  /** As empresas do turno: só as elegíveis agora. O foco da conversa é dica e só vale se for uma delas. */
  private turnScope(event: Event, link: Link, conversation: Conversation, eligible: CompanyOption[], runId: string) {
    return TurnScope.create(this.database.db, eligible, {
      channel: 'WHATSAPP', userId: link.userId, linkId: link.id, conversationId: conversation.id, runId, confirmation: isWahaEvent(event) ? 'TEXT' : undefined,
    }, conversation.companyLinkId);
  }

  private async respond(event: Event, link: Link, conversation: Conversation, eligible: CompanyOption[], batchIds: string[], developerNote?: string): Promise<void> {
    const key = replyKey(event.id);
    if (await this.hasPrimaryReply(event.id)) return this.finish(batchIds);
    if (!this.orchestrator.enabled()) return this.say(event, link, conversation, TEXT.disabled, key, { finishEvents: batchIds });
    const runId = await this.startRun(event, link, eligible);
    const scope = this.turnScope(event, link, conversation, eligible, runId);
    if (!(await Promise.all(scope.companies.map((company) => scope.context(company)))).some(Boolean)) {
      await this.conversations.close(conversation.id, 'LINK_REVOKED');
      return this.plain(event, TEXT.revoked, 'nero-revoked', link.id);
    }
    const pendingSummaries = (await this.actions.pendingAll(conversation.id)).flatMap((action) => {
      const company = scope.byCompanyId(action.companyId);
      return action.summaryText && company ? [{ empresa: company.label, resumo: action.summaryText }] : [];
    });
    const result = await this.orchestrator.run(scope, {
      history: await this.conversations.history(conversation.id),
      pendingSummaries,
      developerNote,
    });
    await this.conversations.append(conversation.id, result.memories.map((memory) => ({ role: 'TOOL' as const, content: memory, source: 'SYSTEM' as const })));
    await this.database.db.update(assistantRuns).set({ status: 'COMPLETED', toolCallCount: sql`coalesce(${assistantRuns.toolCallCount}, 0) + ${result.toolCallCount}`, inputTokens: sql`coalesce(${assistantRuns.inputTokens}, 0) + ${result.inputTokens}`, outputTokens: sql`coalesce(${assistantRuns.outputTokens}, 0) + ${result.outputTokens}`, finishedAt: new Date() }).where(eq(assistantRuns.id, runId));
    // O foco vem sempre do escopo do turno (uma empresa elegível dele), nunca do texto do modelo.
    if (result.focus) await this.conversations.setFocus(conversation.id, result.focus);

    if (result.outcome.kind === 'PROPOSALS') {
      // Todas as propostas do turno saem num único commit (D7). A primeira usa as chaves do evento; as seguintes, o sufixo :p<n>.
      const items = result.outcome.items;
      const proposals: ProposalPresentation[] = items.map((item, index) => ({
        actionId: item.actionId, summary: item.summary, company: { companyId: item.companyId, companyLinkId: item.companyLinkId },
        replyKey: index === 0 ? key : `${key}:p${index + 1}`,
      }));
      try {
        await this.say(event, link, conversation, items[0].summary, key, { proposals, documents: result.documents, finishEvents: batchIds });
      } catch (error) {
        // O commit é único: se a primeira proposta tem a resposta gravada, todas têm.
        if (await this.hasProposalReply(event, conversation.id, items[0].actionId, { reply: proposals[0].replyKey })) {
          this.replied.add(event.id);
          return;
        }
        // Propostas sem mensagem de confirmação deixam de ficar pendentes.
        for (const item of items) await this.actions.supersede(item.actionId, conversation.id, link.userId);
        throw error;
      }
    } else {
      // D6: o modelo pediu para mostrar de novo as pendentes; com alguma valendo, elas saem depois da frase dele.
      if (result.representPending && isWahaEvent(event)
        && await this.representAfterReply(event, link, conversation, scope, result.outcome.text, result.documents, batchIds)) return;
      const [only] = result.usedCompanies;
      await this.say(event, link, conversation, result.outcome.text || EMPTY_REPLY, key, {
        documents: result.documents, finishEvents: batchIds, closeTopic: result.closeAfterTurn,
        // Várias empresas: a do turno só se foi exatamente uma. Uma empresa elegível: sempre a dela (D15).
        company: scope.multi
          ? (result.usedCompanies.length === 1 ? { companyId: only.companyId, companyLinkId: only.companyLinkId } : null)
          : { companyId: scope.companies[0].companyId, companyLinkId: scope.companies[0].companyLinkId },
      });
    }
  }

  /**
   * Spec Correções D6 e R1.5: reapresenta as propostas pendentes de empresas do turno, num commit só, com a frase do modelo
   * antes do primeiro resumo (que vem do banco). A nova saída vira a apresentação vigente. Nunca substitui as pendentes:
   * elas existiam antes do turno. `false`: nenhuma pendente; segue como resposta comum.
   */
  private async representAfterReply(event: Event, link: Link, conversation: Conversation, scope: TurnScope, text: string, documents: ScopedDocument[], batchIds: string[]): Promise<boolean> {
    const pendings = (await this.actions.pendingAll(conversation.id)).filter((action) => action.summaryText && scope.byCompanyId(action.companyId));
    if (!pendings.length) return false;
    const key = replyKey(event.id);
    const proposals: ProposalPresentation[] = pendings.map((action, index) => {
      const company = scope.byCompanyId(action.companyId)!;
      return {
        actionId: action.id, company: { companyId: company.companyId, companyLinkId: company.companyLinkId },
        summary: index === 0 ? [text.trim() || TEXT.representProposal, action.summaryText!].join('\n\n') : action.summaryText!,
        replyKey: index === 0 ? key : `${key}:p${index + 1}`,
      };
    });
    try {
      await this.say(event, link, conversation, proposals[0].summary, key, { proposals, documents, finishEvents: batchIds });
    } catch (error) {
      if (error instanceof ProposalUnavailableError) {
        // Alguma venceu ou foi substituída no intervalo: só a frase do modelo (ou o aviso de expiração) sai, sem âncora.
        this.logger.log({ event: 'nero_proposal_represent_unavailable', conversationId: conversation.id });
        await this.say(event, link, conversation, text.trim() || TEXT.expired, key, { documents, finishEvents: batchIds });
        return true;
      }
      if (await this.hasProposalReply(event, conversation.id, proposals[0].actionId, { reply: key })) {
        this.replied.add(event.id);
        return true;
      }
      throw error;
    }
    this.logger.log({ event: 'nero_proposal_represented', conversationId: conversation.id, actionIds: pendings.map((action) => action.id), reason: 'MODEL' });
    return true;
  }

  /**
   * Resposta fora das condições, conflito na rajada (ou proposta citada que não vale): reapresenta a MESMA proposta, sem modelo
   * e sem gravar. `reason` NOT_LAST cobre qualquer recusa da checagem; o motivo exato vai em waha_typed_decision_refused.
   */
  private async representProposal(event: Event, link: Link, conversation: Conversation, eligible: CompanyOption[], action: { id: string; companyId: string; summaryText: string | null }, prefix: string, reason: 'NOT_LAST' | 'CONFLICT') {
    const key = replyKey(event.id);
    // A saída leva a empresa da proposta (D11 multiempresa).
    const company = refOf(eligible, action.companyId);
    const body = [prefix, action.summaryText ?? ''].filter(Boolean).join('\n\n');
    this.logger.log({ event: 'nero_proposal_represented', conversationId: conversation.id, actionIds: [action.id], reason });
    try {
      return await this.say(event, link, conversation, body, key, { proposal: { actionId: action.id }, company });
    } catch (error) {
      if (error instanceof ProposalUnavailableError) return this.say(event, link, conversation, TEXT.expired, key, { company });
      throw error;
    }
  }

  /** Comando com código (só de propostas antigas): escopo conversa + empresa + usuário + ativação; qualquer falha é recusa segura, sem efeito. */
  private async handleWahaCommand(event: Event, link: Link, conversation: Conversation, eligible: CompanyOption[], command: StoredWahaCommand) {
    const stale = () => this.say(event, link, conversation, TEXT.stale, replyKey(event.id));
    if (conversation.status !== 'ACTIVE' || conversation.activationId !== event.activationId) return stale();
    // O escopo da decisão são as empresas elegíveis agora (não o foco): a empresa certa é a da própria proposta.
    const scope = this.decisionScope(event, link, conversation, eligible);
    const action = await this.actions.byReference(command.hash, scope);
    if (!action) return stale();
    const key = `nero-action:${action.id}:${event.id}`;
    if (command.verb === 'CONFIRMAR') return this.confirmAction(event, link, conversation, eligible, action.id, [event.id]);
    if (action.status === 'EXECUTED') return this.say(event, link, conversation, TEXT.already, key);
    const closed = command.verb === 'CANCELAR'
      ? await this.actions.reject(action.id, conversation.id, link.userId, { unexpired: true })
      : await this.actions.supersede(action.id, conversation.id, link.userId, { unexpired: true });
    if (!closed) return this.say(event, link, conversation, action.status === 'AWAITING_CONFIRMATION' || action.status === 'EXPIRED' ? TEXT.expired : TEXT.stale, key);
    if (command.verb === 'CANCELAR') {
      await this.conversations.append(conversation.id, [{ role: 'TOOL', content: 'Usuário cancelou a proposta. Nada foi gravado.', source: 'SYSTEM' }]);
      return this.say(event, link, conversation, TEXT.canceled, key);
    }
    await this.conversations.append(conversation.id, [{ role: 'USER', content: 'Quero corrigir a proposta.', source: 'TEXT', inboxEventId: event.id }]);
    return this.respond(event, link, conversation, eligible, [event.id], this.correctionNote(eligible, action.companyId));
  }

  /**
   * Spec Correções D9: sem proposta pendente, uma rajada só de CONFIRMAR do vocabulário logo depois da gravação (ou de uma
   * apresentação já vencida) recebe a resposta fixa, sem modelo. A resposta de gravado usa a família de chaves da decisão,
   * então os "sim" seguintes continuam com o eco.
   */
  private async echoDecision(current: TextEvent[], link: Link, conversation: Conversation, eligible: CompanyOption[]): Promise<boolean> {
    const decision = burstDecision(current.map((item) => item.messageText));
    if (decision?.kind !== 'VERB' || decision.verb !== 'CONFIRMAR') return false;
    const last = current[current.length - 1];
    if (!last.activationId || conversation.activationId !== last.activationId) return false;
    const echo = await this.actions.lastDecisionEcho(this.decisionScope(last, link, conversation, eligible));
    if (!echo) return false;
    this.logger.log({ event: 'nero_decision_echo', conversationId: conversation.id, status: echo.status });
    // A saída leva a empresa da proposta (D11 multiempresa).
    const company = refOf(eligible, echo.companyId);
    if (echo.status === 'EXECUTED') await this.say(last, link, conversation, TEXT.already, `nero-action:${echo.actionId}:${last.id}`, { company });
    else await this.say(last, link, conversation, TEXT.expired, replyKey(last.id), { company });
    return true;
  }

  /**
   * Spec Correções R1.1: com proposta pendente, a rajada decide pelo vocabulário (mesmo verbo), reapresenta no conflito,
   * ou vai uma vez ao classificador com o texto juntado (até MAX_CLASSIFIED_REPLY). `false`: segue para o modelo.
   */
  private async routeWahaReply(current: TextEvent[], link: Link, conversation: Conversation, eligible: CompanyOption[], pendings: PendingAction[], batchIds: string[]): Promise<boolean> {
    const last = current[current.length - 1];
    const texts = current.map((item) => item.messageText);
    const inbound = this.burstInbound(current);
    const decision = burstDecision(texts);
    if (decision?.kind === 'VERB') {
      this.logBurst(conversation.id, current.length, 'VERB', decision.verb);
      await this.handleTypedDecision(last, current, inbound, link, conversation, eligible, pendings, decision.verb, batchIds);
      return true;
    }
    if (decision?.kind === 'CONFLICT') {
      this.logBurst(conversation.id, current.length, 'CONFLICT');
      if (pendings.length > 1) await this.refuseManyPending(last, link, conversation, pendings.length);
      else await this.representProposal(last, link, conversation, eligible, pendings[0], TEXT.conflictingReply, 'CONFLICT');
      return true;
    }
    const joined = texts.join('\n');
    const verb = joined.length <= MAX_CLASSIFIED_REPLY ? await this.classifyReply(last, inbound, link, conversation, eligible, pendings, joined) : null;
    this.logBurst(conversation.id, current.length, verb ? 'CLASSIFIER' : 'MODEL', verb ?? undefined);
    if (!verb) return false;
    await this.handleTypedDecision(last, current, inbound, link, conversation, eligible, pendings, verb, batchIds);
    return true;
  }

  /** D3: vale o horário da mensagem mais antiga da rajada e a citação combinada. */
  private burstInbound(burst: Event[]): DecisionInbound {
    const occurredAt = new Date(Math.min(...burst.map((item) => (item.providerOccurredAt ?? item.receivedAt).getTime())));
    return { occurredAt, quote: burstQuote(burst.map((item) => storedQuote(item.payload))) };
  }

  /** Sem conteúdo das mensagens: só o tamanho da rajada e o caminho tomado. */
  private logBurst(conversationId: string, size: number, kind: 'VERB' | 'CONFLICT' | 'CLASSIFIER' | 'MODEL', verb?: WahaVerb) {
    this.logger.log({ event: 'nero_burst_decision', conversationId, size, kind, ...(verb ? { verb } : {}) });
  }

  /**
   * Segunda camada da resposta escrita: só quando o vocabulário não decidiu, o texto (a rajada juntada por quebra de linha)
   * é curto e há uma proposta valendo para ele (D3; com várias pendentes, a citada). Sem isso, ou com OUTRO: null, e a
   * rajada segue para o modelo.
   */
  private async classifyReply(last: Event, inbound: DecisionInbound, link: Link, conversation: Conversation, eligible: CompanyOption[], pendings: Array<{ id: string }>, text: string): Promise<WahaVerb | null> {
    if (!this.decisions || text.length > MAX_CLASSIFIED_REPLY || conversation.activationId !== last.activationId) return null;
    if (pendings.length > 1 && typeof inbound.quote !== 'string') return null;
    const scope = this.decisionScope(last, link, conversation, eligible);
    let open = false;
    for (const candidate of pendings) {
      if (await this.actions.typedDecisionCheck(candidate.id, scope, inbound) === 'OK') { open = true; break; }
    }
    if (!open) return null;
    const verb = await this.decisions.classify(text);
    this.logger.log({ event: 'nero_reply_classified', conversationId: conversation.id, verb: verb ?? 'OUTRO' });
    return verb;
  }

  /** Onde uma decisão WAHA vale: esta conversa e as empresas elegíveis agora (a empresa da proposta decide o resto). */
  private decisionScope(event: Event, link: Link, conversation: Conversation, eligible: CompanyOption[]): DecisionScope {
    return { connectionId: event.connectionId, activationId: event.activationId!, linkId: link.id, recipientId: event.senderId,
      conversationId: conversation.id, companyIds: eligible.map((company) => company.companyId), userId: link.userId };
  }

  /** Spec D8: com mais de uma proposta aguardando, a resposta digitada não decide e nada é reapresentado. */
  private async refuseManyPending(event: Event, link: Link, conversation: Conversation, pending: number) {
    this.logger.log({ event: 'nero_multiple_pending_refused', conversationId: conversation.id, pendingCount: pending });
    return this.say(event, link, conversation, isWahaEvent(event) ? TEXT.manyPendingWaha : TEXT.manyPendingMeta, replyKey(event.id));
  }

  /** Nota ao modelo quando o usuário pede mudança numa proposta: cita a empresa dela (Spec Correções R1.4). */
  private correctionNote(eligible: CompanyOption[], companyId: string) {
    return `O usuário pediu mudança na proposta da ${labelOf(eligible, companyId) ?? 'empresa'}. Se ele disse o que mudar, prepare uma nova proposta completa com a mudança. Se não disse, pergunte o que ele quer mudar.`;
  }

  /**
   * Decisão digitada (vocabulário ou classificador) de uma rajada: decide só sob as condições de 5.4 e da D3; fora delas,
   * reapresenta a proposta. Com mais de uma pendente (D8 multiempresa) só vale citando a mensagem de uma delas.
   */
  private async handleTypedDecision(last: Event, burst: Event[], inbound: DecisionInbound, link: Link, conversation: Conversation, eligible: CompanyOption[], pendings: PendingAction[], verb: WahaVerb, batchIds: string[]) {
    if (conversation.activationId !== last.activationId) return this.say(last, link, conversation, TEXT.stale, replyKey(last.id));
    const scope = this.decisionScope(last, link, conversation, eligible);
    let pending: PendingAction | null = pendings.length === 1 ? pendings[0] : null;
    if (pending) {
      const check = await this.actions.typedDecisionCheck(pending.id, scope, inbound);
      if (check !== 'OK') {
        this.logger.log({ event: 'waha_typed_decision_refused', actionId: pending.id, reason: check });
        return this.representProposal(last, link, conversation, eligible, pending, TEXT.representProposal, 'NOT_LAST');
      }
    } else {
      // Sem citação de uma das propostas não há como saber qual delas o usuário quis decidir.
      if (typeof inbound.quote === 'string') {
        for (const candidate of pendings) {
          if (await this.actions.typedDecisionCheck(candidate.id, scope, inbound) === 'OK') { pending = candidate; break; }
        }
      }
      if (!pending) return this.refuseManyPending(last, link, conversation, pendings.length);
    }
    if (verb === 'CONFIRMAR') return this.confirmAction(last, link, conversation, eligible, pending.id, batchIds);
    const key = `nero-action:${pending.id}:${last.id}`;
    if (verb === 'CANCELAR') {
      if (!await this.actions.reject(pending.id, conversation.id, link.userId, { unexpired: true })) return this.say(last, link, conversation, TEXT.expired, key);
      await this.conversations.append(conversation.id, [{ role: 'TOOL', content: 'Usuário cancelou a proposta. Nada foi gravado.', source: 'SYSTEM' }]);
      return this.say(last, link, conversation, TEXT.canceled, key);
    }
    if (!await this.actions.supersede(pending.id, conversation.id, link.userId, { unexpired: true })) return this.say(last, link, conversation, TEXT.expired, key);
    // D8: os textos reais da rajada (revalidados contra redação e retenção) entram no histórico, nunca uma frase fixa.
    const saved = await this.appendTurn(conversation.id, burst);
    if (!saved) return;
    return this.respond(saved, link, conversation, eligible, batchIds, this.correctionNote(eligible, pending.companyId));
  }

  private async confirmAction(event: Event, link: Link, conversation: Conversation, eligible: CompanyOption[], actionId: string, batchIds: string[]) {
    const key = `nero-action:${actionId}:${event.id}`;
    // A confirmação roda no contexto da empresa da própria proposta, que precisa estar entre as elegíveis agora.
    const companyId = await this.actions.companyOf(actionId, conversation.id, link.userId);
    if (!companyId || !eligible.some((option) => option.companyId === companyId)) return this.say(event, link, conversation, TEXT.stale, key);
    const runId = await this.startRun(event, link, eligible);
    const scope = this.turnScope(event, link, conversation, eligible, runId);
    const company = scope.byCompanyId(companyId);
    const ctx = company ? await scope.context(company) : null;
    if (!ctx) { await this.conversations.close(conversation.id, 'LINK_REVOKED'); return this.plain(event, TEXT.revoked, 'nero-revoked', link.id); }
    // Toda saída desta confirmação leva a empresa da ação (D11).
    const out = { company: { companyId: ctx.companyId, companyLinkId: ctx.companyLinkId } };
    // D18: só a confirmação WAHA leva a entrada de origem; é ela que permite o acompanhamento fiscal responder no mesmo endereço.
    const result = await this.actions.confirm(actionId, isWahaEvent(event) ? { ...ctx, replyTo: { inboxEventId: event.id } } : ctx);
    await this.database.db.update(assistantRuns).set({ status: 'COMPLETED', finishedAt: new Date() }).where(eq(assistantRuns.id, ctx.runId));
    if (result.status === 'EXECUTED') {
      await this.conversations.append(conversation.id, [{ role: 'TOOL', content: `Proposta confirmada e gravada: ${result.labels.join('; ')}.`, source: 'SYSTEM' }]);
      const lines = [`✅ Pronto! Gravei na ${bold(ctx.companyName)}:`, ...result.labels.map((label) => `• ${label}`), ...(result.followups ? ['', NFSE_TEXT.followupPromise] : [])];
      return this.say(event, link, conversation, lines.join('\n'), key, out);
    }
    if (result.status === 'ALREADY_EXECUTED') return this.say(event, link, conversation, TEXT.already, key, out);
    if (result.status === 'COMPANY_READ_ONLY') {
      // RN-25: recusa fixa, sem passar pelo modelo.
      await this.conversations.append(conversation.id, [{ role: 'TOOL', content: `A confirmação foi recusada e nada foi salvo. Motivo: ${result.message}`, source: 'SYSTEM' }]);
      return this.say(event, link, conversation, `⚠️ Nada foi gravado. ${result.message}`, key, out);
    }
    if ('current' in result) return this.say(event, link, conversation, result.current === 'EXPIRED' ? TEXT.expired : TEXT.stale, key, out);
    if (!('cause' in result)) return;
    if (result.status === 'RETRYABLE') return this.say(event, link, conversation, isWahaEvent(event) ? TEXT.retryWaha : TEXT.retry, key, out);
    const cause = describeCause(result.cause);
    await this.conversations.append(conversation.id, [{ role: 'TOOL', content: `A gravação confirmada falhou e nada foi salvo. Motivo: ${cause}`, source: 'SYSTEM' }]);
    // Arquivo indisponível: o pedido de reenvio é um texto fixo, sem passar pelo modelo.
    if (result.fixedReply || !this.orchestrator.enabled()) return this.say(event, link, conversation, `⚠️ Nada foi gravado. ${result.cause.message}`, key, out);
    return this.respond(event, link, conversation, eligible, batchIds, `A gravação confirmada falhou e nada foi salvo. Motivo: ${cause}. Comece a resposta com "⚠️ Nada foi gravado." Explique o motivo em palavras simples e sugira uma correção concreta.`);
  }

  private async cancelAction(event: Event, link: Link, conversation: Conversation, eligible: CompanyOption[], actionId: string) {
    // Só se cancela proposta de empresa elegível agora; fora disso o botão é de uma proposta que não vale mais.
    const companyId = await this.actions.companyOf(actionId, conversation.id, link.userId);
    const canceled = companyId !== null && eligible.some((option) => option.companyId === companyId)
      && await this.actions.reject(actionId, conversation.id, link.userId);
    if (canceled) await this.conversations.append(conversation.id, [{ role: 'TOOL', content: 'Usuário cancelou a proposta. Nada foi gravado.', source: 'SYSTEM' }]);
    return this.say(event, link, conversation, canceled ? TEXT.canceled : TEXT.stale, `nero-action:${actionId}:${event.id}`);
  }
}
