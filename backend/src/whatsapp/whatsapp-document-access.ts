import { Logger } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import { companyOperational } from '../accounts/account-policy.js';
import type { DatabaseService } from '../database/database.module.js';
import { runWithContext } from '../database/tenant-context.js';

export const DOCUMENT_READ_ONLY = 'COMPANY_READ_ONLY';
const logger = new Logger('WhatsAppDocumentAccess');

/**
 * Spec Planos RN-23 e RN-25: arquivo enfileirado antes do bloqueio não sai de empresa só leitura. Conferido a cada tentativa,
 * antes de abrir os bytes ou despachar. Mensagem de texto não passa por aqui. Saída sem empresa segue a regra existente do ramo.
 */
export async function documentAllowed(database: DatabaseService, message: { id: string; companyId: string | null }): Promise<boolean> {
  if (!message.companyId) return true;
  // Spec RLS 01 (E19): companyOperational lê companies e accounts, sob RLS; o worker consulta no contexto de job da empresa da mensagem.
  const companyId = message.companyId;
  const [row] = await runWithContext({ kind: 'job', userId: null, companyIds: [companyId] }, () =>
    database.db.execute<{ ok: boolean }>(sql`select ${companyOperational(sql`${companyId}::uuid`)} as ok`));
  if (row?.ok === true) return true;
  logger.warn({ event: 'whatsapp_document_read_only', outboundMessageId: message.id });
  return false;
}
