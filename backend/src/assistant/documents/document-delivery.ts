import { Inject, Injectable } from '@nestjs/common';
import { whatsappConnections, whatsappLinks } from '@gestaonf/database/schema';
import { and, eq } from 'drizzle-orm';
import { DatabaseService } from '../../database/database.module.js';
import { MetaCloudClient } from '../../whatsapp/meta-cloud.client.js';
import type { ExecutionContext } from '../execution-context.js';
import type { OutgoingDocument } from '../tools/types.js';

export const DOCUMENT_CAPTION_MAX = 1024;

/** Um documento pode levar a resposta como legenda. As demais respostas seguem antes dos documentos. */
export function splitReply(text: string, documents: OutgoingDocument[], hasButtons: boolean): {
  captioned: OutgoingDocument | null;
  separate: OutgoingDocument[];
} {
  if (!hasButtons && documents.length === 1 && text.length <= DOCUMENT_CAPTION_MAX) {
    return { captioned: documents[0], separate: [] };
  }
  return { captioned: null, separate: documents };
}

/** Usa o número do vínculo da conversa para preparar o PDF que o outbox entregará. */
@Injectable()
export class NeroDocumentDelivery {
  constructor(
    @Inject(DatabaseService) private readonly database: DatabaseService,
    @Inject(MetaCloudClient) private readonly meta: MetaCloudClient,
  ) {}

  async upload(ctx: ExecutionContext, file: { bytes: Buffer; fileName: string }) {
    const [link] = await this.database.db.select({ phoneNumberId: whatsappConnections.phoneNumberId })
      .from(whatsappLinks)
      .innerJoin(whatsappConnections, eq(whatsappConnections.id, whatsappLinks.connectionId))
      .where(and(eq(whatsappLinks.id, ctx.linkId), eq(whatsappLinks.userId, ctx.userId), eq(whatsappLinks.status, 'ACTIVE')))
      .limit(1);
    if (!link) throw new Error('Vínculo indisponível para envio');
    return this.meta.uploadMedia(link.phoneNumberId, { ...file, mimeType: 'application/pdf' });
  }
}
