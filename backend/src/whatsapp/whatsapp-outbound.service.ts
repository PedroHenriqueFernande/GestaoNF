import { BadRequestException, Inject, Injectable } from '@nestjs/common';
import { integrationOutbox, whatsappConnections, whatsappOutboundMessages } from '@gestaonf/database/schema';
import { and, eq, sql } from 'drizzle-orm';
import { DatabaseService } from '../database/database.module.js';
import { WAHA_PROPOSAL_POLL } from '../assistant/actions/waha-action-command.js';
import type { OutboundButton } from './meta-cloud.client.js';
import { associateWahaStaging } from './waha-pdf-staging.js';

type Executor = Pick<DatabaseService['db'], 'insert' | 'select' | 'update'>;
/** Tipos de documento que o Nero envia (Spec Nero XMLs D11), com a extensão exigida no nome do arquivo. */
export const OUTBOUND_DOCUMENT_TYPES = { 'application/pdf': '.pdf', 'application/zip': '.zip' } as const;
export type OutboundMimeType = keyof typeof OUTBOUND_DOCUMENT_TYPES;
const isOutboundMimeType = (value: string): value is OutboundMimeType => Object.keys(OUTBOUND_DOCUMENT_TYPES).includes(value);
/** Meta: `media_id` já enviado. WAHA: arquivo preparado no banco (`stagingId`), criptografado e de vida curta; sem `mimeType` é PDF. */
export type OutboundDocument = { mediaId: string; fileName: string } | { kind: 'WAHA_STAGED'; stagingId: string; fileName: string; mimeType?: OutboundMimeType };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isStagedDocument = (document: OutboundDocument | null | undefined): document is Extract<OutboundDocument, { kind: 'WAHA_STAGED' }> =>
  Boolean(document && 'kind' in document && document.kind === 'WAHA_STAGED');
/** Tipo de um documento WAHA: ausente vale PDF (saídas gravadas antes do campo); fora da lista, null. */
export function documentMimeType(document: Extract<OutboundDocument, { kind: 'WAHA_STAGED' }>): OutboundMimeType | null {
  const type: string = document.mimeType ?? 'application/pdf';
  return isOutboundMimeType(type) ? type : null;
}
export type OutboundInput = {
  connectionId: string;
  recipientId: string;
  body: string;
  logicalKey: string;
  linkId?: string | null;
  companyId?: string | null;
  companyLinkId?: string | null;
  requestId?: string | null;
  conversationId?: string | null;
  /** Endereço de chat da entrada de origem (WAHA). Autorização usa `recipientId`; este campo só diz para onde responder. */
  chatId?: string | null;
  /** Geração herdada da entrada de origem. Sem ela, vale a geração vigente da conexão no enfileiramento. */
  activationId?: string | null;
  /** Horário original da entrada WAHA de origem; o prazo de entrega da saída conta dele. */
  originAt?: Date | null;
  /** Proposta que esta saída apresenta (WAHA). A mesma referência interna vai no payload da outbox. */
  assistantActionId?: string | null;
  /** A saída só é despachada depois de a de chave lógica `predecessorLogicalKey` terminar (ex.: propostas seguidas, em ordem). */
  predecessorLogicalKey?: string;
};

@Injectable()
export class WhatsAppOutboundService {
  constructor(@Inject(DatabaseService) private readonly database: DatabaseService) {}

  private async enqueue(input: OutboundInput & (
    | { messageType: 'TEXT' }
    | { messageType: 'INTERACTIVE'; buttons: OutboundButton[] }
    | { messageType: 'DOCUMENT'; document: OutboundDocument; predecessorLogicalKey?: string }
    | { messageType: 'POLL'; predecessorLogicalKey: string }
  ), transaction?: Executor) {
    const insert = async (tx: Executor) => {
      // Geração da conexão no momento do enfileiramento: o consumidor recusa a saída se a ativação mudar.
      const [connection] = await tx.select({ activationId: whatsappConnections.activationId }).from(whatsappConnections).where(eq(whatsappConnections.id, input.connectionId)).limit(1);
      const activationId = input.activationId !== undefined ? input.activationId : connection?.activationId ?? null;
      const [message] = await tx.insert(whatsappOutboundMessages).values({
        connectionId: input.connectionId, activationId, recipientId: input.recipientId, chatId: input.chatId ?? null, originAt: input.originAt ?? null, assistantActionId: input.assistantActionId ?? null, body: input.body, messageType: input.messageType,
        interactive: input.messageType === 'INTERACTIVE' ? { buttons: input.buttons } : null,
        document: input.messageType === 'DOCUMENT' ? input.document : null,
        logicalKey: input.logicalKey, linkId: input.linkId ?? null, companyId: input.companyId ?? null,
        companyLinkId: input.companyLinkId ?? null, requestId: input.requestId ?? null, conversationId: input.conversationId ?? null,
      }).onConflictDoNothing({ target: whatsappOutboundMessages.logicalKey }).returning({ id: whatsappOutboundMessages.id });
      if (!message) return null;
      // O PDF preparado só é ligado à saída no mesmo commit que a cria; falha de ligação desfaz a saída e a outbox.
      let stagingId: string | null = null;
      if (input.messageType === 'DOCUMENT' && isStagedDocument(input.document)) {
        stagingId = input.document.stagingId;
        if (!activationId) throw new BadRequestException('PDF preparado indisponível');
        const linked = await associateWahaStaging(tx, {
          stagingId, outboundMessageId: message.id, connectionId: input.connectionId, activationId,
          companyId: input.companyId ?? '', linkId: input.linkId ?? '', conversationId: input.conversationId ?? '',
        });
        if (!linked) throw new BadRequestException('PDF preparado indisponível');
      }
      await tx.insert(integrationOutbox).values({
        topic: 'whatsapp.outbound', aggregateId: message.id,
        payload: {
          outboundMessageId: message.id, activationId,
          ...(stagingId ? { stagingId } : {}),
          ...(input.assistantActionId ? { assistantActionId: input.assistantActionId } : {}),
          ...(input.predecessorLogicalKey !== undefined ? { predecessorLogicalKey: input.predecessorLogicalKey } : {}),
        },
      });
      return message.id;
    };
    return transaction ? insert(transaction) : this.database.db.transaction(insert);
  }

  enqueueText(input: OutboundInput, transaction?: Executor) {
    return this.enqueue({ ...input, messageType: 'TEXT' }, transaction);
  }

  /** Mensagem com até 3 botões de resposta (limites da Meta: corpo 1024, título 20, id 256). */
  async enqueueInteractive(input: OutboundInput & { buttons: OutboundButton[] }, transaction?: Executor) {
    if (input.buttons.length < 1 || input.buttons.length > 3) throw new BadRequestException('Use de 1 a 3 botões');
    if (input.body.length > 1024) throw new BadRequestException('Texto da mensagem com botões acima de 1024 caracteres');
    if (input.buttons.some((button) => !button.title.trim() || button.title.length > 20 || !button.id || button.id.length > 256)) throw new BadRequestException('Botão inválido');
    if (new Set(input.buttons.map((button) => button.id)).size !== input.buttons.length || new Set(input.buttons.map((button) => button.title.trim().toLowerCase())).size !== input.buttons.length) throw new BadRequestException('Botões repetidos');
    return this.enqueue({ ...input, messageType: 'INTERACTIVE' }, transaction);
  }

  /** O contexto obrigatório permite revalidar o acesso no worker, antes de enviar o media_id. */
  async enqueueDocument(input: OutboundInput & { document: OutboundDocument; predecessorLogicalKey?: string }, transaction?: Executor) {
    if (!input.linkId || !input.companyId || !input.companyLinkId || !input.conversationId) {
      throw new BadRequestException('Documento exige vínculo, empresa e conversa');
    }
    if (!input.body.trim() || input.body.length > 1024) throw new BadRequestException('Legenda do documento deve ter de 1 a 1024 caracteres');
    const { document } = input;
    const reference = isStagedDocument(document) ? UUID.test(document.stagingId) : 'mediaId' in document && Boolean(document.mediaId);
    if (!document.fileName || !reference) throw new BadRequestException('Documento inválido');
    if (isStagedDocument(document)) {
      // Tipo fora da lista ou nome com outra extensão: nunca vira envio (um ZIP rotulado como PDF quebraria o arquivo).
      const type = documentMimeType(document);
      if (!type || !document.fileName.toLowerCase().endsWith(OUTBOUND_DOCUMENT_TYPES[type])) throw new BadRequestException('Documento inválido');
    }
    return this.enqueue({ ...input, messageType: 'DOCUMENT' }, transaction);
  }

  /**
   * Enquete "Posso gravar?" que apresenta uma proposta (WAHA). Só sai depois do resumo (`predecessorLogicalKey`) e só se a
   * proposta seguir pendente; o contexto obrigatório permite revalidar o acesso no worker.
   */
  async enqueuePoll(input: OutboundInput & { assistantActionId: string; predecessorLogicalKey: string }, transaction?: Executor) {
    if (!input.chatId || !input.linkId || !input.conversationId || !input.assistantActionId) throw new BadRequestException('Enquete exige chat, vínculo, conversa e proposta');
    return this.enqueue({ ...input, body: WAHA_PROPOSAL_POLL.name, messageType: 'POLL' }, transaction);
  }

  /** Enquetes já criadas para a proposta (limita a reapresentação) e se alguma terminou em falha. */
  async proposalPolls(actionId: string) {
    const [row] = await this.database.db.select({ total: sql<number>`count(*)::int`, failed: sql<number>`(count(*) filter (where ${whatsappOutboundMessages.status} = 'FAILED'))::int` })
      .from(whatsappOutboundMessages).where(and(eq(whatsappOutboundMessages.assistantActionId, actionId), eq(whatsappOutboundMessages.messageType, 'POLL')));
    return { total: row?.total ?? 0, failed: (row?.failed ?? 0) > 0 };
  }
}
