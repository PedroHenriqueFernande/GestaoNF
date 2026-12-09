// Confirmação de proposta fiscal pelo NiloService completo (Spec Nero NFS-e D18, RN20, 9.2): pergunta no resumo, replyTo e promessa do aviso.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import * as s from '@gestaonf/database/schema';
import type { ExecutionContext } from '../src/assistant/execution-context.js';
import { NFSE_TEXT } from '../src/assistant/nfse-texts.js';
import { createMultiCompanyKit, propose, say, type MultiCompanyKit } from './helpers/nero-multicompany-kit.js';

let kit: MultiCompanyKit;
const seen: Array<ExecutionContext['replyTo']> = [];
beforeAll(async () => {
  kit = await createMultiCompanyKit({ companies: ['A'] });
  // Operação fiscal falsa: o que se prova aqui é o caminho do Nilo, não o domínio (coberto em nero-nfse-operations).
  kit.registry.registerWrite({ kind: 'WRITE', name: 'nota_falsa', permission: 'sales.access', description: 'teste', schema: z.object({}).strict(),
    summarize: () => 'Nota falsa',
    execute: async (_tx, ctx, _args, options) => {
      if (!options.dryRun) seen.push(ctx.replyTo);
      return { entityId: null, label: 'Emissão da NFS-e do pedido 12345 enviada à SEFIN', summary: 'Emitir NFS-e do pedido 12345', fiscal: { kind: 'ISSUE', environment: 'HOMOLOGATION', notes: 1 } };
    } });
});
afterAll(async () => { await kit?.close(); });

const process = (id: string) => kit.nilo.processInboxEvent(id, kit.activationId);
async function sentRows(conversationId: string) {
  const rows = (await kit.outbound()).filter((row) => row.conversationId === conversationId);
  for (const [index, row] of rows.entries()) {
    if (row.status === 'SENT') continue;
    await kit.db.update(s.whatsappOutboundMessages).set({ status: 'SENT', sentAt: new Date(Date.now() - 5000), providerMessageId: `TEXT${index}${randomUUID().replace(/-/g, '').slice(0, 12)}` })
      .where(eq(s.whatsappOutboundMessages.id, row.id));
  }
  return (await kit.outbound()).filter((row) => row.conversationId === conversationId);
}

describe('confirmação fiscal no WAHA (T6)', () => {
  it('o resumo abre com a pergunta fiscal; o "sim" leva replyTo e a resposta promete o aviso', async () => {
    kit.model.script = [propose(['nota_falsa', {}]), say('ok')];
    await process(await kit.inbox('emite a nota do pedido 12345'));
    const conversation = (await kit.conversation())!;
    const rows = await sentRows(conversation.id);
    const summary = rows.find((row) => row.assistantActionId && row.messageType === 'TEXT')!;
    expect(summary.body.split('\n')[0]).toBe(`Emitir nota de homologação na *${kit.companies.A.tradeName}*?`);
    const yes = await kit.inbox('sim');
    await process(yes);
    expect(seen.at(-1)).toEqual({ inboxEventId: yes });
    const last = (await kit.outbound()).filter((row) => row.conversationId === conversation.id).at(-1)!;
    expect(last.body).toBe([`✅ Pronto! Gravei na *${kit.companies.A.tradeName}*:`, '• Emissão da NFS-e do pedido 12345 enviada à SEFIN', '', NFSE_TEXT.followupPromise].join('\n'));
  });

  it('Meta (botão): sem replyTo e sem a promessa', async () => {
    kit.model.script = [propose(['nota_falsa', {}]), say('ok')];
    await process(await kit.inbox('emite de novo', { chatId: null }));
    const conversation = (await kit.conversation())!;
    const [action] = await kit.db.select().from(s.assistantActions).where(and(eq(s.assistantActions.conversationId, conversation.id), eq(s.assistantActions.status, 'AWAITING_CONFIRMATION')));
    await process(await kit.inbox('', { chatId: null, messageType: 'interactive', messageText: null, payload: { source: 'META', interactive: { button_reply: { id: `nero:confirm:${action.id}` } } } }));
    expect(seen.at(-1)).toBeUndefined();
    const last = (await kit.outbound()).filter((row) => row.conversationId === conversation.id).at(-1)!;
    expect(last.body).not.toContain(NFSE_TEXT.followupPromise);
  });
});
