// Operação enviar_xmls_contador (Spec Nero XMLs 7.2, RN10 a RN14, D4 e D5).
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as s from '@gestaonf/database/schema';
import { loadExecutionContext } from '../src/assistant/execution-context.js';
import { ACCOUNTING_EMAIL_MISSING_TEXT, XML_EMAIL_TOO_LARGE } from '../src/assistant/tools/xml-tools.js';
import { NOT_ALLOWED_GUIDANCE } from '../src/permissions/actor.js';
import { ACCOUNTANT, PRODUCTION_EMAIL_ENV, productionWorld, seedDocument } from './accountant-xml-fixtures.js';
import { adminContextDatabaseOf, seedMember } from './helpers/crm-test-env.js';
import { contextFor, proposed, refused, xmlNero } from './helpers/nero-xml-kit.js';
import { createIsolatedDatabase } from './nfse-fixtures.js';

let env: Awaited<ReturnType<typeof createIsolatedDatabase>>;
beforeAll(async () => { env = await createIsolatedDatabase('nero_xml_acc'); });
afterAll(async () => { await env?.drop(); });
const at = new Date('2026-11-10T12:00:00Z');
const DASH = /[–—]/;
const CHANGED = 'O resultado desta operação mudou desde o resumo. Peça uma nova proposta para conferir antes de confirmar.';
const send = (ano = 2026, mes = 11) => ({ tool: 'enviar_xmls_contador', args: { ano, mes } });
const deliveriesOf = (companyId: string) => env.db.select().from(s.accountantXmlDeliveries).where(eq(s.accountantXmlDeliveries.companyId, companyId));
const emailsOf = (companyId: string) => env.db.select().from(s.emailMessages).where(eq(s.emailMessages.companyId, companyId));

describe('enviar_xmls_contador', () => {
  it('propõe com quantidade e destinatário mascarado sem gravar no ensaio; a confirmação cria um envio MANUAL do usuário', async () => {
    const { world, sale } = await productionWorld(env.db);
    await seedDocument(env.db, world, sale, { number: 1, authorizedAt: at });
    await seedDocument(env.db, world, sale, { number: 2, authorizedAt: at });
    const nero = xmlNero(env.db);
    const ctx = await contextFor(env.db, world);
    const p = proposed(await nero.actions.propose(ctx, [send()]));
    expect(p.summary).toContain('1. Enviar ao contador os XMLs de 2 notas de 11/2026 para c***@example.test.');
    expect(p.summary).not.toMatch(DASH);
    expect(await deliveriesOf(world.company)).toHaveLength(0);
    expect(await emailsOf(world.company)).toHaveLength(0);
    expect(await nero.actions.confirm(p.actionId, ctx)).toMatchObject({ status: 'EXECUTED', labels: ['XMLs de 11/2026 enviados ao contador'] });
    const rows = await deliveriesOf(world.company);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ trigger: 'MANUAL', requestedByUserId: world.owner, recipient: ACCOUNTANT, documentCount: 2, status: 'QUEUED' });
  });

  it('uma nota no singular; duas confirmações simultâneas geram um envio; nova proposta do mesmo mês gera outro', async () => {
    const { world, sale } = await productionWorld(env.db);
    await seedDocument(env.db, world, sale, { number: 1, authorizedAt: at });
    const nero = xmlNero(env.db);
    const ctx = await contextFor(env.db, world);
    const p = proposed(await nero.actions.propose(ctx, [send()]));
    expect(p.summary).toContain('Enviar ao contador os XMLs de 1 nota de 11/2026');
    const outcomes = await Promise.all([nero.actions.confirm(p.actionId, ctx), nero.actions.confirm(p.actionId, ctx)]);
    expect(outcomes.map((outcome) => outcome.status).sort()).toEqual(['ALREADY_EXECUTED', 'EXECUTED']);
    expect(await deliveriesOf(world.company)).toHaveLength(1);
    const again = proposed(await nero.actions.propose(ctx, [send()]));
    expect(again.summary).not.toMatch(/já enviado/i);
    expect(await nero.actions.confirm(again.actionId, ctx)).toMatchObject({ status: 'EXECUTED' });
    expect(await deliveriesOf(world.company)).toHaveLength(2);
  });

  it('recusas na proposta: sem e-mail (M7), mês vazio, mês futuro e acima de 10 MB (M6)', async () => {
    const semEmail = await productionWorld(env.db, null);
    await seedDocument(env.db, semEmail.world, semEmail.sale, { number: 1, authorizedAt: at });
    const nero = xmlNero(env.db);
    expect(refused(await nero.actions.propose(await contextFor(env.db, semEmail.world), [send()])).message).toBe(ACCOUNTING_EMAIL_MISSING_TEXT);
    const vazio = await productionWorld(env.db);
    const ctxVazio = await contextFor(env.db, vazio.world);
    expect(refused(await nero.actions.propose(ctxVazio, [send(2026, 10)])).message).toBe('Não há XMLs autorizados no período 10/2026.');
    expect(refused(await nero.actions.propose(ctxVazio, [send(2100, 1)])).message).toBe('Escolha um mês que já começou.');
    const grande = await productionWorld(env.db);
    await seedDocument(env.db, grande.world, grande.sale, { number: 1, authorizedAt: at, xml: `<NFSe>${'z'.repeat(5000)}</NFSe>` });
    const small = xmlNero(env.db, { attachmentLimit: 50 });
    expect(refused(await small.actions.propose(await contextFor(env.db, grande.world), [send()])).message).toBe(XML_EMAIL_TOO_LARGE);
  });

  it('nota autorizada ou e-mail trocado entre a proposta e a confirmação: o resultado mudou e nada é enviado', async () => {
    const { world, sale } = await productionWorld(env.db);
    await seedDocument(env.db, world, sale, { number: 1, authorizedAt: at });
    const nero = xmlNero(env.db, { emailEnv: PRODUCTION_EMAIL_ENV });
    const ctx = await contextFor(env.db, world);
    const first = proposed(await nero.actions.propose(ctx, [send()]));
    await seedDocument(env.db, world, sale, { number: 2, authorizedAt: at });
    expect(await nero.actions.confirm(first.actionId, ctx)).toMatchObject({ status: 'FAILED', cause: { kind: 'CONFLICT', message: CHANGED } });
    const second = proposed(await nero.actions.propose(ctx, [send()]));
    await env.db.update(s.companies).set({ accountingEmail: 'outro@escritorio.com.br' }).where(eq(s.companies.id, world.company));
    expect(await nero.actions.confirm(second.actionId, ctx)).toMatchObject({ status: 'FAILED', cause: { kind: 'CONFLICT', message: CHANGED } });
    expect(await deliveriesOf(world.company)).toHaveLength(0);
  });

  it('sem fiscal.xml_export: fora do catálogo e proposta negada com o texto padrão', async () => {
    const { world, sale } = await productionWorld(env.db);
    await seedDocument(env.db, world, sale, { number: 1, authorizedAt: at });
    const member = await seedMember(env.db, { accountId: world.actor.accountId, companyId: world.company }, 'COLLABORATOR', ['company.access']);
    const nero = xmlNero(env.db);
    const ctx = await contextFor(env.db, world, member);
    expect(nero.registry.writeOperations(ctx).map((op) => op.name)).not.toContain('enviar_xmls_contador');
    expect(refused(await nero.actions.propose(ctx, [send()]))).toMatchObject({ kind: 'FORBIDDEN', message: NOT_ALLOWED_GUIDANCE });
  });

  it('permissão revogada entre a proposta e a confirmação: negado com o texto padrão e nada é gravado', async () => {
    const { world, sale } = await productionWorld(env.db);
    await seedDocument(env.db, world, sale, { number: 1, authorizedAt: at });
    const member = await seedMember(env.db, { accountId: world.actor.accountId, companyId: world.company }, 'COLLABORATOR', ['company.access', 'fiscal.xml_export']);
    const nero = xmlNero(env.db);
    const ctx = await contextFor(env.db, world, member);
    const p = proposed(await nero.actions.propose(ctx, [send()]));
    await env.db.update(s.accountMembers).set({ permissions: ['company.access'] }).where(eq(s.accountMembers.userId, member));
    // Na mensagem seguinte o ator é reavaliado (loadExecutionContext), na mesma conversa.
    const { actor: _actor, timezone: _timezone, today: _today, ...base } = ctx;
    const fresh = await loadExecutionContext(adminContextDatabaseOf(env.db).db, base);
    if (!fresh) throw new Error('Membro sem acesso à empresa');
    expect(await nero.actions.confirm(p.actionId, fresh)).toMatchObject({ status: 'FAILED', cause: { kind: 'FORBIDDEN', message: NOT_ALLOWED_GUIDANCE } });
    expect(await deliveriesOf(world.company)).toHaveLength(0);
    expect(await emailsOf(world.company)).toHaveLength(0);
  });

  it('recusa da base de e-mail mantém a mensagem atual', async () => {
    const { world, sale } = await productionWorld(env.db, 'outro@example.test');
    await seedDocument(env.db, world, sale, { number: 1, authorizedAt: at });
    const cause = refused(await xmlNero(env.db).actions.propose(await contextFor(env.db, world), [send()]));
    expect(cause.message).toBe('Sem domínio próprio, envie ao e-mail da conta Resend ou aos destinatários de simulação');
  });
});
