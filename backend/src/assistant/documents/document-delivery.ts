import { Inject, Injectable } from '@nestjs/common';
import { neroConversations, whatsappConnections, whatsappLinks } from '@gestaonf/database/schema';
import { and, eq, ne } from 'drizzle-orm';
import { DatabaseService } from '../../database/database.module.js';
import { MetaCloudClient } from '../../whatsapp/meta-cloud.client.js';
import type { ExecutionContext } from '../execution-context.js';
import { WahaPdfStagingService, WahaStagingError } from './waha-pdf-staging.service.js';
import type { OutboundMimeType } from '../../whatsapp/whatsapp-outbound.service.js';
import type { OutgoingDocument } from '../tools/types.js';

export const DOCUMENT_CAPTION_MAX = 1024;

/** Um documento pode levar a resposta como legenda. As demais respostas seguem antes dos documentos. */
export function splitReply<T extends OutgoingDocument>(text: string, documents: T[], hasButtons: boolean): {
  captioned: T | null;
  separate: T[];
} {
  if (!hasButtons && documents.length === 1 && text.length <= DOCUMENT_CAPTION_MAX) {
    return { captioned: documents[0], separate: [] };
  }
  return { captioned: null, separate: documents };
}

export type UploadedDocument = { mediaId: string } | { kind: 'WAHA_STAGED'; stagingId: string; mimeType: OutboundMimeType };

/**
 * Prepara o arquivo (PDF ou ZIP) que a saída entregará. Meta: upload ao número do vínculo (`media_id`). WAHA: bytes criptografados no
 * banco (sem armazenamento externo), presos ao vínculo, à conversa e à geração da conexão; só a saída que os associa os usa.
 */
@Injectable()
export class NeroDocumentDelivery {
  constructor(
    @Inject(DatabaseService) private readonly database: DatabaseService,
    @Inject(MetaCloudClient) private readonly meta: MetaCloudClient,
    @Inject(WahaPdfStagingService) private readonly staging: WahaPdfStagingService,
  ) {}

  async upload(ctx: ExecutionContext, file: { bytes: Buffer; fileName: string; mimeType: OutboundMimeType }): Promise<UploadedDocument> {
    const [link] = await this.database.db.select({
      phoneNumberId: whatsappConnections.phoneNumberId, provider: whatsappConnections.provider, connectionId: whatsappConnections.id,
      activationId: whatsappConnections.activationId, connectionStatus: whatsappConnections.status, environment: whatsappConnections.environment,
    }).from(whatsappLinks)
      .innerJoin(whatsappConnections, eq(whatsappConnections.id, whatsappLinks.connectionId))
      .where(and(eq(whatsappLinks.id, ctx.linkId), eq(whatsappLinks.userId, ctx.userId), eq(whatsappLinks.status, 'ACTIVE')))
      .limit(1);
    if (!link) throw new Error('Vínculo indisponível para envio');
    if (link.provider === 'WAHA') {
      // A conversa precisa estar aberta neste vínculo e usuário, com a empresa do contexto no escopo dela (ou, numa conversa
      // legada sem escopo, no foco), e a conexão precisa estar na geração vigente.
      const [conversation] = await this.database.db.select({ scope: neroConversations.companyScope, focusLinkId: neroConversations.companyLinkId })
        .from(neroConversations).where(and(
          eq(neroConversations.id, ctx.conversationId), eq(neroConversations.linkId, ctx.linkId), eq(neroConversations.userId, ctx.userId),
          ne(neroConversations.status, 'CLOSED'),
        )).limit(1);
      const inScope = conversation && (conversation.scope ? conversation.scope.includes(ctx.companyLinkId) : conversation.focusLinkId === ctx.companyLinkId);
      if (!inScope || link.connectionStatus !== 'ACTIVE' || !link.activationId) throw new WahaStagingError('UNAVAILABLE');
      const environment = link.environment === 'PRODUCTION' ? 'PRODUCTION' : 'DEVELOPMENT';
      const { stagingId } = await this.staging.stage({
        connectionId: link.connectionId, environment, activationId: link.activationId,
        companyId: ctx.companyId, userId: ctx.userId, linkId: ctx.linkId, conversationId: ctx.conversationId,
      }, { bytes: file.bytes });
      return { kind: 'WAHA_STAGED', stagingId, mimeType: file.mimeType };
    }
    if (!link.phoneNumberId) throw new Error('Envio de documento indisponível para este canal');
    return this.meta.uploadMedia(link.phoneNumberId, file);
  }
}
