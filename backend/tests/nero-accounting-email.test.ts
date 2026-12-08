// E-mail da contabilidade pelo Nero (Spec Nero XMLs 7.3, RN15 a RN22, D6 a D9).
import { Logger } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import * as s from '@gestaonf/database/schema';
import type { ExecutionContext } from '../src/assistant/execution-context.js';
import { ReceivedMediaService } from '../src/assistant/media/received-media.service.js';
import type { DatabaseService } from '../src/database/database.module.js';
import { NOT_ALLOWED_GUIDANCE } from '../src/permissions/actor.js';
import { EMAIL_INVALID, EMAIL_NOT_TYPED, EMAIL_UNCHANGED, typedEmailMatches } from '../src/assistant/tools/company-operations.js';
import { ACCOUNTANT, PRODUCTION_EMAIL_ENV, productionWorld, seedDocument } from './accountant-xml-fixtures.js';
import { seedMember } from './helpers/crm-test-env.js';
import { contextFor, proposed, refused, say, xmlNero } from './helpers/nero-xml-kit.js';
import { createIsolatedDatabase } from './nfse-fixtures.js';

let env: Awaited<ReturnType<typeof createIsolatedDatabase>>;
beforeAll(async () => { env = await createIsolatedDatabase('nero_acc_email'); });
afterAll(async () => { await env?.drop(); });
afterEach(() => vi.restoreAllMocks());

/** Mensagem digitada cuja origem (entrada do WhatsApp) já foi redigida pela retenção. */
async function sayRedacted(ctx: ExecutionContext, content: string) {
  const [link] = await env.db.select().from(s.whatsappLinks).where(eq(s.whatsappLinks.id, ctx.linkId));
  const [event] = await env.db.insert(s.whatsappInboxEvents).values({ connectionId: link.connectionId, providerMessageId: randomUUID(), senderId: link.senderId,
    eventType: 'MESSAGE', messageType: 'text', messageText: null, payload: {}, redactedAt: new Date() }).returning();
  await say(env.db, ctx, content, 'TEXT', 'USER', event.id);
}

/** Legenda gravada exatamente como na produção: ReceivedMediaService.register (marcador MEDIA e legenda TEXT na entrada da foto). */
async function caption(nero: ReturnType<typeof xmlNero>, ctx: ExecutionContext, content: string) {
  const [link] = await env.db.select().from(s.whatsappLinks).where(eq(s.whatsappLinks.id, ctx.linkId));
  const [event] = await env.db.insert(s.whatsappInboxEvents).values({ connectionId: link.connectionId, providerMessageId: randomUUID(), senderId: link.senderId,
    eventType: 'MESSAGE', messageType: 'image', messageText: content, payload: { source: 'WAHA', media: { mimetype: 'image/jpeg', filename: null } } }).returning();
  const media = new ReceivedMediaService({ db: env.db } as unknown as DatabaseService, undefined as never, undefined as never);
  const [outcome] = await media.register(env.db, ctx.conversationId, [event]);
  // Fixa a premissa: se o register mudar a forma gravada, este teste avisa.
  expect(outcome.messages.map((m) => [m.role, m.source])).toEqual([['USER', 'MEDIA'], ['USER', 'TEXT']]);
  await nero.conversations.append(ctx.conversationId, outcome.messages);
}

describe('typedEmailMatches (D7)', () => {
  it('acha o e-mail inteiro sem diferenciar maiúsculas e sem formatação nem pontuação final', () => {
    expect(typedEmailMatches(['o novo é *Contab@Escritorio.com.br*.'], 'contab@escritorio.com.br')).toBe(true);
    expect(typedEmailMatches(['manda para <contab@escritorio.com.br>, por favor'], 'CONTAB@escritorio.com.br')).toBe(true);
    expect(typedEmailMatches(['mailto:contab@escritorio.com.br!'], 'contab@escritorio.com.br')).toBe(true);
  });
  it('não aceita parte de outro e-mail nem texto sem o e-mail', () => {
    expect(typedEmailMatches(['xa@b.com.br'], 'a@b.com')).toBe(false);
    expect(typedEmailMatches(['a@b.com.br'], 'a@b.com')).toBe(false);
    expect(typedEmailMatches(['troca o e-mail da contabilidade'], 'a@b.com')).toBe(false);
    expect(typedEmailMatches([], 'a@b.com')).toBe(false);
  });
});

describe('typedUserTexts (RN17)', () => {
  it('só mensagens do usuário digitadas, desta conversa e com origem válida', async () => {
    const { world } = await productionWorld(env.db);
    const nero = xmlNero(env.db);
    const ctx = await contextFor(env.db, world);
    const other = await contextFor(env.db, world);
    await say(env.db, ctx, 'digitado@escritorio.com.br');
    await say(env.db, ctx, 'falado@escritorio.com.br', 'AUDIO');
    await caption(nero, ctx, 'legenda@escritorio.com.br');
    await env.db.insert(s.neroMessages).values({ conversationId: ctx.conversationId, role: 'USER', source: 'TEXT', content: 'semorigem@escritorio.com.br' });
    await say(env.db, ctx, 'nero@escritorio.com.br', 'TEXT', 'ASSISTANT');
    await say(env.db, ctx, 'ferramenta@escritorio.com.br', 'SYSTEM', 'TOOL');
    await say(env.db, other, 'outra@escritorio.com.br');
    await sayRedacted(ctx, 'redigido@escritorio.com.br');
    expect(await nero.conversations.typedUserTexts(ctx.conversationId)).toEqual(['digitado@escritorio.com.br']);
  });
});

const CHANGED = 'O resultado desta operação mudou desde o resumo. Peça uma nova proposta para conferir antes de confirmar.';
const change = (email: string) => ({ tool: 'alterar_email_contabilidade', args: { email } });
const accountingEmailOf = async (companyId: string) => (await env.db.select({ value: s.companies.accountingEmail }).from(s.companies).where(eq(s.companies.id, companyId)))[0].value;

describe('alterar_email_contabilidade', () => {
  it('e-mail digitado: resumo com o e-mail completo e o atual mascarado; grava só ao confirmar; log sem e-mail', async () => {
    const { world } = await productionWorld(env.db);
    const nero = xmlNero(env.db);
    const ctx = await contextFor(env.db, world);
    await say(env.db, ctx, 'o e-mail novo da contabilidade é *Novo@Escritorio.com.br*.');
    const p = proposed(await nero.actions.propose(ctx, [change(' novo@escritorio.com.br ')]));
    expect(p.summary).toContain('1. Alterar o e-mail da contabilidade para novo@escritorio.com.br (hoje: c***@example.test). Os XMLs passam a ir para este e-mail, inclusive no envio automático (dias 1 a 5), se estiver ligado em Configurações.');
    expect(p.summary).not.toMatch(/[–—]/);
    expect(await accountingEmailOf(world.company)).toBe(ACCOUNTANT);
    const spy = vi.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    expect(await nero.actions.confirm(p.actionId, ctx)).toMatchObject({ status: 'EXECUTED', labels: ['E-mail da contabilidade alterado'] });
    expect(await accountingEmailOf(world.company)).toBe('novo@escritorio.com.br');
    const logged = JSON.stringify(spy.mock.calls);
    expect(logged).toContain('nero_accounting_email_changed');
    expect(logged).not.toMatch(/novo@|contador@/i);
  });

  it('sem e-mail cadastrado o resumo diz "não cadastrado"', async () => {
    const { world } = await productionWorld(env.db, null);
    const nero = xmlNero(env.db);
    const ctx = await contextFor(env.db, world);
    await say(env.db, ctx, 'cadastra contab@escritorio.com.br');
    expect(proposed(await nero.actions.propose(ctx, [change('contab@escritorio.com.br')])).summary).toContain('(hoje: não cadastrado)');
  });

  it('e-mail que não foi digitado pelo usuário nesta conversa: M8 e nada muda', async () => {
    const { world } = await productionWorld(env.db);
    const nero = xmlNero(env.db);
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    for (const [source, role] of [['AUDIO', 'USER'], ['TEXT', 'ASSISTANT'], ['SYSTEM', 'TOOL']] as const) {
      const ctx = await contextFor(env.db, world);
      await say(env.db, ctx, 'falado@escritorio.com.br', source, role);
      expect(refused(await nero.actions.propose(ctx, [change('falado@escritorio.com.br')])).message).toBe(EMAIL_NOT_TYPED);
    }
    const captioned = await contextFor(env.db, world);
    await caption(nero, captioned, 'falado@escritorio.com.br');
    expect(refused(await nero.actions.propose(captioned, [change('falado@escritorio.com.br')])).message).toBe(EMAIL_NOT_TYPED);
    const redacted = await contextFor(env.db, world);
    await sayRedacted(redacted, 'falado@escritorio.com.br');
    expect(refused(await nero.actions.propose(redacted, [change('falado@escritorio.com.br')])).message).toBe(EMAIL_NOT_TYPED);
    const partial = await contextFor(env.db, world);
    await say(env.db, partial, 'xa@escritorio.com.br');
    expect(refused(await nero.actions.propose(partial, [change('a@escritorio.com.br')])).message).toBe(EMAIL_NOT_TYPED);
    expect(await accountingEmailOf(world.company)).toBe(ACCOUNTANT);
    expect(JSON.stringify(warn.mock.calls)).toContain('nero_accounting_email_not_typed');
    expect(JSON.stringify(warn.mock.calls)).not.toContain('falado@');
  });

  it('e-mail inválido (M9) e igual ao atual (M10)', async () => {
    const { world } = await productionWorld(env.db);
    const nero = xmlNero(env.db);
    const ctx = await contextFor(env.db, world);
    await say(env.db, ctx, 'contador e CONTADOR@EXAMPLE.TEST');
    expect(refused(await nero.actions.propose(ctx, [change('contador')])).message).toBe(EMAIL_INVALID);
    expect(refused(await nero.actions.propose(ctx, [change('CONTADOR@EXAMPLE.TEST')])).message).toBe(EMAIL_UNCHANGED);
  });

  it('sem company.edit: fora do catálogo e negado com o texto padrão', async () => {
    const { world } = await productionWorld(env.db);
    const member = await seedMember(env.db, { accountId: world.actor.accountId, companyId: world.company }, 'COLLABORATOR', ['company.access', 'fiscal.xml_export']);
    const nero = xmlNero(env.db);
    const ctx = await contextFor(env.db, world, member);
    await say(env.db, ctx, 'novo@escritorio.com.br');
    expect(nero.registry.writeOperations(ctx).map((op) => op.name)).not.toContain('alterar_email_contabilidade');
    expect(refused(await nero.actions.propose(ctx, [change('novo@escritorio.com.br')]))).toMatchObject({ kind: 'FORBIDDEN', message: NOT_ALLOWED_GUIDANCE });
  });

  it('alteração no site entre a proposta e a confirmação: o resultado mudou', async () => {
    const { world } = await productionWorld(env.db);
    const nero = xmlNero(env.db);
    const ctx = await contextFor(env.db, world);
    await say(env.db, ctx, 'novo@escritorio.com.br');
    const p = proposed(await nero.actions.propose(ctx, [change('novo@escritorio.com.br')]));
    await env.db.update(s.companies).set({ accountingEmail: 'site@escritorio.com.br' }).where(eq(s.companies.id, world.company));
    expect(await nero.actions.confirm(p.actionId, ctx)).toMatchObject({ status: 'FAILED', cause: { kind: 'CONFLICT', message: CHANGED } });
    expect(await accountingEmailOf(world.company)).toBe('site@escritorio.com.br');
  });
});

describe('garantia de e-mail digitado também na confirmação (RN17)', () => {
  it('origem da mensagem redigida entre a proposta e a confirmação: a confirmação falha e o e-mail não muda', async () => {
    const { world } = await productionWorld(env.db);
    const nero = xmlNero(env.db);
    const ctx = await contextFor(env.db, world);
    const [link] = await env.db.select().from(s.whatsappLinks).where(eq(s.whatsappLinks.id, ctx.linkId));
    const [event] = await env.db.insert(s.whatsappInboxEvents).values({ connectionId: link.connectionId, providerMessageId: randomUUID(), senderId: link.senderId,
      eventType: 'MESSAGE', messageType: 'text', messageText: 'cadastra novo@escritorio.com.br', payload: {} }).returning();
    await say(env.db, ctx, 'cadastra novo@escritorio.com.br', 'TEXT', 'USER', event.id);
    const p = proposed(await nero.actions.propose(ctx, [change('novo@escritorio.com.br')]));
    await env.db.update(s.whatsappInboxEvents).set({ messageText: null, payload: {}, redactedAt: new Date() }).where(eq(s.whatsappInboxEvents.id, event.id));
    expect(await nero.actions.confirm(p.actionId, ctx)).toMatchObject({ status: 'FAILED', cause: { message: EMAIL_NOT_TYPED } });
    expect(await accountingEmailOf(world.company)).toBe(ACCOUNTANT);
  });
});

describe('legenda gravada como na produção não comprova o e-mail (RN17, Errata 2)', () => {
  it('só a legenda tem o e-mail: M8 na proposta e nada muda', async () => {
    const { world } = await productionWorld(env.db);
    const nero = xmlNero(env.db);
    const ctx = await contextFor(env.db, world);
    await caption(nero, ctx, 'legenda@escritorio.com.br');
    expect(refused(await nero.actions.propose(ctx, [change('legenda@escritorio.com.br')])).message).toBe(EMAIL_NOT_TYPED);
    expect(await accountingEmailOf(world.company)).toBe(ACCOUNTANT);
  });

  it('texto digitado redigido depois da proposta, legenda com o mesmo e-mail continua: a confirmação falha com M8', async () => {
    const { world } = await productionWorld(env.db);
    const nero = xmlNero(env.db);
    const ctx = await contextFor(env.db, world);
    await say(env.db, ctx, 'cadastra novo@escritorio.com.br');
    await caption(nero, ctx, 'novo@escritorio.com.br');
    const p = proposed(await nero.actions.propose(ctx, [change('novo@escritorio.com.br')]));
    await env.db.update(s.whatsappInboxEvents).set({ messageText: null, payload: {}, redactedAt: new Date() })
      .where(eq(s.whatsappInboxEvents.messageType, 'text'));
    expect(await nero.actions.confirm(p.actionId, ctx)).toMatchObject({ status: 'FAILED', cause: { message: EMAIL_NOT_TYPED } });
    expect(await accountingEmailOf(world.company)).toBe(ACCOUNTANT);
  });
});

describe('mesmo lote: alterar e enviar (RN20, D8)', () => {
  const at = new Date('2026-11-10T12:00:00Z');
  const send = { tool: 'enviar_xmls_contador', args: { ano: 2026, mes: 11 } };

  it('alterar primeiro: o envio usa o e-mail novo na mesma transação', async () => {
    const { world, sale } = await productionWorld(env.db, null);
    await seedDocument(env.db, world, sale, { number: 1, authorizedAt: at });
    const nero = xmlNero(env.db, { emailEnv: PRODUCTION_EMAIL_ENV });
    const ctx = await contextFor(env.db, world);
    await say(env.db, ctx, 'cadastra contab@escritorio.com.br e manda os XMLs de novembro pro contador');
    const p = proposed(await nero.actions.propose(ctx, [change('contab@escritorio.com.br'), send]));
    expect(p.summary).toContain('1. Alterar o e-mail da contabilidade para contab@escritorio.com.br (hoje: não cadastrado).');
    expect(p.summary).toContain('2. Enviar ao contador os XMLs de 1 nota de 11/2026 para c***@escritorio.com.br.');
    expect(await nero.actions.confirm(p.actionId, ctx)).toMatchObject({ status: 'EXECUTED' });
    const [delivery] = await env.db.select().from(s.accountantXmlDeliveries).where(eq(s.accountantXmlDeliveries.companyId, world.company));
    expect(delivery.recipient).toBe('contab@escritorio.com.br');
  });

  it('ordem invertida não envia para o e-mail novo: o envio vem antes e encontra a empresa sem e-mail', async () => {
    const { world, sale } = await productionWorld(env.db, null);
    await seedDocument(env.db, world, sale, { number: 1, authorizedAt: at });
    const nero = xmlNero(env.db, { emailEnv: PRODUCTION_EMAIL_ENV });
    const ctx = await contextFor(env.db, world);
    await say(env.db, ctx, 'contab@escritorio.com.br');
    expect(refused(await nero.actions.propose(ctx, [send, change('contab@escritorio.com.br')])).message).toBe('A empresa não tem e-mail da contabilidade cadastrado.');
  });
});
