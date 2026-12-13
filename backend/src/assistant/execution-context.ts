// backend/src/assistant/execution-context.ts
import { companies } from '@gestaonf/database/schema';
import { eq } from 'drizzle-orm';
import type { Actor } from '../permissions/actor.js';
import { resolveActor } from '../permissions/permission-resolver.js';
import { runWithContext, type TenantContext } from '../database/tenant-context.js';
import type { DbExecutor } from './db-types.js';

/** Autoridade de uma execução do Nero. Sempre montada pelo sistema; a IA nunca preenche estes campos. */
export type ExecutionContext = {
  channel: 'WHATSAPP';
  /** Como o usuário decide uma proposta. Ausente = botões (Meta); `TEXT` = resposta escrita ao resumo (WAHA). Nunca enquete. */
  confirmation?: 'BUTTONS' | 'TEXT';
  /** Só na confirmação WAHA (Spec Nero NFS-e D18): a entrada que confirmou. O aviso de desfecho responde no endereço dela. */
  replyTo?: { inboxEventId: string };
  userId: string;
  companyId: string;
  companyLinkId: string;
  companyName: string;
  linkId: string;
  conversationId: string;
  runId: string;
  actor: Actor;
  timezone: string;
  today: string;
};

/** Contexto de banco de uma execução do Nero: o usuário que fala e a empresa escolhida (Spec RLS 00, R16 e R17). */
export function tenantContextOf(ctx: Pick<ExecutionContext, 'userId' | 'companyId'>): TenantContext {
  return { kind: 'user', userId: ctx.userId, companyIds: [ctx.companyId] };
}

export function localDate(timezone: string, now = new Date()) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
}

export async function loadExecutionContext(db: DbExecutor, base: Omit<ExecutionContext, 'actor' | 'timezone' | 'today'>): Promise<ExecutionContext | null> {
  const actor = await resolveActor(db, base.userId, base.companyId);
  if (!actor) return null;
  // R25 (Spec RLS 01): o fuso é lido no contexto da empresa que o resolveActor acabou de autorizar.
  // Dentro de transação, vale o contexto dela (o SET LOCAL já foi aplicado no BEGIN).
  const [company] = await runWithContext({ kind: 'user', userId: base.userId, companyIds: [base.companyId] }, () =>
    db.select({ timezone: companies.timezone }).from(companies).where(eq(companies.id, base.companyId)).limit(1));
  if (!company) return null;
  return { ...base, actor, timezone: company.timezone, today: localDate(company.timezone) };
}
