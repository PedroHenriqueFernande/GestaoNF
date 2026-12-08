import { BadGatewayException, BadRequestException, Injectable } from '@nestjs/common';
import type { OutboundMimeType } from './whatsapp-outbound.service.js';

export type OutboundButton = { id: string; title: string };

type MetaPayload = { id?: string; messages?: { id?: string }[]; error?: { code?: number; message?: string } } | null;
const DOCUMENT_MAX_BYTES = 100 * 1024 * 1024;

function credentials() {
  const token = process.env.META_ACCESS_TOKEN;
  if (!token) throw new BadGatewayException('META_ACCESS_TOKEN não configurado');
  return { token, version: process.env.META_GRAPH_API_VERSION ?? 'v26.0' };
}

function metaError(response: Response, payload: MetaPayload) {
  const error = new BadGatewayException(payload?.error?.message ?? `Meta respondeu HTTP ${response.status}`);
  return Object.assign(error, { providerCode: payload?.error?.code, httpStatus: response.status });
}

@Injectable()
export class MetaCloudClient {
  private async post(phoneNumberId: string, recipientId: string, message: Record<string, unknown>) {
    const { token, version } = credentials();
    const response = await fetch(`https://graph.facebook.com/${version}/${encodeURIComponent(phoneNumberId)}/messages`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ messaging_product: 'whatsapp', recipient_type: 'individual', to: recipientId, ...message }),
      signal: AbortSignal.timeout(15_000),
    });
    const payload: MetaPayload = await response.json().catch(() => null);
    if (!response.ok || !payload?.messages?.[0]?.id) throw metaError(response, payload);
    return { providerMessageId: payload.messages[0].id };
  }

  sendText(phoneNumberId: string, recipientId: string, body: string) {
    return this.post(phoneNumberId, recipientId, { type: 'text', text: { preview_url: false, body } });
  }

  sendInteractive(phoneNumberId: string, recipientId: string, body: string, buttons: OutboundButton[]) {
    return this.post(phoneNumberId, recipientId, {
      type: 'interactive',
      interactive: { type: 'button', body: { text: body }, action: { buttons: buttons.map((button) => ({ type: 'reply', reply: { id: button.id, title: button.title } })) } },
    });
  }

  /** O upload retorna um media_id reutilizável por 30 dias na Meta. */
  async uploadMedia(phoneNumberId: string, file: { bytes: Buffer; mimeType: OutboundMimeType; fileName: string }) {
    if (file.bytes.length > DOCUMENT_MAX_BYTES) throw new BadRequestException('Documento acima de 100 MB');
    const { token, version } = credentials();
    const form = new FormData();
    form.set('messaging_product', 'whatsapp');
    form.set('type', file.mimeType);
    form.set('file', new Blob([new Uint8Array(file.bytes)], { type: file.mimeType }), file.fileName);
    const response = await fetch(`https://graph.facebook.com/${version}/${encodeURIComponent(phoneNumberId)}/media`, {
      method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: form, signal: AbortSignal.timeout(30_000),
    });
    const payload: MetaPayload = await response.json().catch(() => null);
    if (!response.ok || typeof payload?.id !== 'string' || !payload.id) throw metaError(response, payload);
    return { mediaId: payload.id };
  }

  sendDocument(phoneNumberId: string, recipientId: string, document: { mediaId: string; fileName: string; caption: string | null }) {
    return this.post(phoneNumberId, recipientId, {
      type: 'document',
      document: { id: document.mediaId, filename: document.fileName, ...(document.caption ? { caption: document.caption } : {}) },
    });
  }
}
