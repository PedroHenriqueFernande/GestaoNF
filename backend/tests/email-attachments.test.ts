// backend/tests/email-attachments.test.ts
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHash, randomUUID } from 'node:crypto';
import { eq, inArray } from 'drizzle-orm';
import * as s from '@gestaonf/database/schema';
import { emailErrorCode, EMAIL_ATTACHMENT_MAX_BYTES } from '../src/emails/emails.service.js';
import { EmailProviderError } from '../src/emails/resend-provider.service.js';
import { createIsolatedDatabase, createWorld, type World } from './nfse-fixtures.js';
import { ACCOUNTANT, emailStack, PRODUCTION_EMAIL_ENV } from './accountant-xml-fixtures.js';

let env: Awaited<ReturnType<typeof createIsolatedDatabase>>;
let world: World;
beforeAll(async () => { env = await createIsolatedDatabase('email_attach'); world = await createWorld(env.db, 'PRODUCTION'); });
afterAll(async () => { await env?.drop(); });

const input = { to: ACCOUNTANT, subject: 'XMLs', message: 'Segue o arquivo.' };
const attachment = (text = 'zip') => ({ filename: 'XMLs.zip', contentType: 'application/zip', content: Buffer.from(text) });

const clearQueue = () => env.db.update(s.emailMessages).set({ sendStatus: 'CANCELED' }).where(inArray(s.emailMessages.sendStatus, ['QUEUED', 'RETRYING']));

describe('anexo na base de e-mail', () => {
  it('grava o anexo na mesma transação e inclui o anexo no hash', async () => {
    const { emails } = emailStack(env.db);
    const key = `test-attach/${randomUUID()}`;
    const email = await env.db.transaction(tx => emails.enqueueInTx(tx, { companyId: world.company, userId: world.owner }, input, key, 'ACCOUNTANT_XML', undefined, attachment()));
    const [row] = await env.db.select().from(s.emailAttachments).where(eq(s.emailAttachments.emailMessageId, email.id));
    expect(row).toMatchObject({ filename: 'XMLs.zip', contentType: 'application/zip', sizeBytes: 3, sha256: createHash('sha256').update('zip').digest('hex') });
    await expect(env.db.transaction(tx => emails.enqueueInTx(tx, { companyId: world.company, userId: world.owner }, input, key, 'ACCOUNTANT_XML', undefined, attachment('outro')))).rejects.toThrow('Chave de envio já usada');
  });
  it('mantém o hash antigo de mensagens sem anexo', async () => {
    const { emails } = emailStack(env.db);
    const email = await emails.enqueue({ companyId: world.company, userId: world.owner }, input, `plain/${randomUUID()}`, 'MESSAGE');
    const [row] = await env.db.select().from(s.emailMessages).where(eq(s.emailMessages.id, email.id));
    expect(row.requestHash).toBe(createHash('sha256').update(JSON.stringify({ ...input, purpose: 'MESSAGE' })).digest('hex'));
  });
  it('recusa anexo acima do limite', async () => {
    const { emails } = emailStack(env.db);
    const big = { ...attachment(), content: Buffer.alloc(EMAIL_ATTACHMENT_MAX_BYTES + 1) };
    await expect(env.db.transaction(tx => emails.enqueueInTx(tx, { companyId: world.company, userId: world.owner }, input, `big/${randomUUID()}`, 'ACCOUNTANT_XML', undefined, big))).rejects.toMatchObject({ response: { code: 'EMAIL_ATTACHMENT_SIZE' } });
  });
  it('expõe códigos nas recusas', async () => {
    const test = emailStack(env.db);
    const refused = await test.emails.enqueue({ companyId: world.company, userId: world.owner }, { ...input, to: 'outro@example.test' }, `code/${randomUUID()}`, 'MESSAGE').catch(error => error);
    expect(emailErrorCode(refused)).toBe('EMAIL_RECIPIENT_NOT_ALLOWED');
    const production = emailStack(env.db, PRODUCTION_EMAIL_ENV);
    await env.db.insert(s.emailMessages).values({ companyId: world.company, createdByUserId: world.owner, requestKey: `bounce/${randomUUID()}`, requestHash: '0'.repeat(64), purpose: 'MESSAGE', fromAddress: 'x@gestaonf.test', toAddress: 'rejeitado@example.test', subject: 'x', textBody: 'x', htmlBody: 'x', testMode: false, deliveryStatus: 'BOUNCED' });
    const suppressed = await production.emails.enqueue({ companyId: world.company, userId: world.owner }, { ...input, to: 'rejeitado@example.test' }, `code/${randomUUID()}`, 'MESSAGE').catch(error => error);
    expect(emailErrorCode(suppressed)).toBe('EMAIL_RECIPIENT_SUPPRESSED');
    const stranger = await test.emails.enqueue({ companyId: world.company, userId: world.other }, input, `code/${randomUUID()}`, 'MESSAGE').catch(error => error);
    expect(emailErrorCode(stranger)).toBe('EMAIL_SENDER_NOT_MEMBER');
  });
  it('despacha o anexo em base64 e repete os mesmos bytes na retentativa', async () => {
    await clearQueue();
    const stack = emailStack(env.db);
    const content = Buffer.from('conteudo-do-zip');
    const email = await env.db.transaction(tx => stack.emails.enqueueInTx(tx, { companyId: world.company, userId: world.owner }, input, `dispatch/${randomUUID()}`, 'ACCOUNTANT_XML', undefined, { filename: 'XMLs.zip', contentType: 'application/zip', content }));
    stack.send.mockRejectedValueOnce(new EmailProviderError('network_error', true, true));
    await stack.dispatcher.dispatchOne();
    await env.db.update(s.emailMessages).set({ availableAt: new Date(0), lastAttemptAt: new Date(0) }).where(eq(s.emailMessages.id, email.id));
    await stack.dispatcher.dispatchOne();
    const payloads = stack.send.mock.calls.map(call => call[0]);
    expect(payloads).toHaveLength(2);
    for (const payload of payloads) expect(payload.attachments).toEqual([{ filename: 'XMLs.zip', content: content.toString('base64') }]);
    expect(stack.send.mock.calls[0][1]).toBe(stack.send.mock.calls[1][1]);
  });
  it('não manda attachments em e-mail sem anexo', async () => {
    await clearQueue();
    const stack = emailStack(env.db);
    await stack.emails.enqueue({ companyId: world.company, userId: world.owner }, input, `plain-dispatch/${randomUUID()}`, 'ACCOUNTANT_XML');
    await env.db.update(s.emailMessages).set({ lastAttemptAt: new Date(0) });
    await stack.dispatcher.dispatchOne();
    expect(stack.send).toHaveBeenCalledTimes(1);
    expect(stack.send.mock.calls[0][0]).not.toHaveProperty('attachments');
  });
  it('o lease supera o timeout do provedor: 120 s com anexo e 60 s sem anexo', async () => {
    const leaseSeconds = async (withAttachment: boolean) => {
      await clearQueue();
      const stack = emailStack(env.db);
      const key = `lease/${randomUUID()}`;
      const email = await env.db.transaction(tx => stack.emails.enqueueInTx(tx, { companyId: world.company, userId: world.owner }, input, key, 'ACCOUNTANT_XML', undefined, withAttachment ? attachment() : undefined));
      await env.db.update(s.emailMessages).set({ lastAttemptAt: new Date(0) }); // o despachante espera 1 s entre envios de qualquer mensagem
      let seconds = 0;
      stack.send.mockImplementationOnce(async () => {
        const [row] = await env.db.select().from(s.emailMessages).where(eq(s.emailMessages.id, email.id));
        seconds = Math.round((row.leaseUntil!.getTime() - row.lastAttemptAt!.getTime()) / 1000);
        return randomUUID();
      });
      await stack.dispatcher.dispatchOne();
      return seconds;
    };
    expect(await leaseSeconds(true)).toBe(120);
    expect(await leaseSeconds(false)).toBe(60);
  });
});
