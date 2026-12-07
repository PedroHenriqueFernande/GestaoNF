// backend/src/whatsapp/whatsapp-media.service.ts
import { Inject, Injectable } from '@nestjs/common';
import { whatsappConnections } from '@gestaonf/database/schema';
import { eq } from 'drizzle-orm';
import { DatabaseService } from '../database/database.module.js';
import { MediaRejectedError, MetaMediaClient } from './meta-media.client.js';
import { WahaClient, WahaTransientError } from './waha.client.js';
import { WhatsAppConnectionService } from './whatsapp-connection.service.js';

/** O que a mídia recebida precisa para ser buscada: a identidade persistida da própria entrada, nunca um URL. */
export type MediaOrigin = {
  connectionId: string;
  activationId: string | null;
  chatId: string | null;
  providerMessageId: string;
  messageType: string | null;
  payload: Record<string, unknown>;
};

export type MediaDownloadOptions = {
  maxBytes: number;
  sha256?: string | null;
  /** MIME declarado pela entrada. Quando o provedor serve outro tipo, a mídia é recusada. */
  mimeType?: string | null;
};

/** Metadados tipados da mídia de uma entrada WAHA (o webhook guarda só `{ mimetype, filename }`). */
export function wahaMediaOf(event: { payload: Record<string, unknown> }) {
  if (event.payload.source !== 'WAHA') return null;
  const media = event.payload.media;
  if (!media || typeof media !== 'object' || Array.isArray(media)) return null;
  const { mimetype, filename } = media as { mimetype?: unknown; filename?: unknown };
  return {
    mimeType: typeof mimetype === 'string' && mimetype ? mimetype : null,
    fileName: typeof filename === 'string' && filename ? filename : null,
  };
}

/**
 * Leitura de mídia recebida, por provedor. Meta segue pelo cliente legado com o `media_id` do payload histórico (sem
 * reescrevê-lo). WAHA busca pela identidade (chat e mensagem) já persistida, só com a geração da entrada vigente. Quem
 * chama já fez as checagens de vínculo, permissão e cota: este serviço nunca decide acesso, só transporta.
 */
@Injectable()
export class WhatsAppMediaService {
  constructor(
    @Inject(DatabaseService) private readonly database: Pick<DatabaseService, 'db'>,
    @Inject(MetaMediaClient) private readonly meta: MetaMediaClient,
    @Inject(WahaClient) private readonly waha: WahaClient,
    @Inject(WhatsAppConnectionService) private readonly connections: WhatsAppConnectionService,
  ) {}

  async download(event: MediaOrigin, options: MediaDownloadOptions): Promise<{ bytes: Buffer; mimeType: string | null }> {
    const [connection] = await this.database.db.select({ provider: whatsappConnections.provider, phoneNumberId: whatsappConnections.phoneNumberId })
      .from(whatsappConnections).where(eq(whatsappConnections.id, event.connectionId)).limit(1);
    if (!connection) throw new MediaRejectedError('INVALID');
    if (connection.provider === 'META') {
      const body = event.messageType ? event.payload[event.messageType] : null;
      const id = body && typeof body === 'object' && 'id' in body && typeof body.id === 'string' ? body.id : null;
      if (!id || !connection.phoneNumberId) throw new MediaRejectedError('INVALID');
      return this.meta.download(id, connection.phoneNumberId, { maxBytes: options.maxBytes, sha256: options.sha256 });
    }
    // WAHA: sem chat ou com geração que não é a vigente (ou conexão fora da seleção) nada é buscado.
    if (!event.chatId || await this.connections.generation(event.connectionId, event.activationId) !== 'CURRENT') throw new WahaTransientError('GENERATION');
    return this.waha.downloadMedia(event.chatId, event.providerMessageId, { maxBytes: options.maxBytes, expectedMimeType: options.mimeType ?? null, sha256: options.sha256 });
  }
}
