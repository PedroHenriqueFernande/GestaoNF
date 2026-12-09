// Tabela nero_nfse_followups (Spec Nero NFS-e 8.6): alvo coerente com o tipo, encerramento coerente com o status, unicidade e cascata.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import * as s from '@gestaonf/database/schema';
import { violatedConstraint } from '../src/common/validate.js';
import { createNeroContext } from './helpers/nero-test-kit.js';
import { createConfirmedSale, createIsolatedDatabase, createWorld, seedCancellationEvent, seedEmission } from './nfse-fixtures.js';

let env: Awaited<ReturnType<typeof createIsolatedDatabase>>;
beforeAll(async () => { env = await createIsolatedDatabase('nero_nfse_fu'); });
afterAll(async () => { await env?.drop(); });
const failure = (query: Promise<unknown>) => query.then(() => null, (error: unknown) => violatedConstraint(error));

async function base() {
  const world = await createWorld(env.db);
  const sale = await createConfirmedSale(env.db, world);
  const { emission, document } = await seedEmission(env.db, world, sale, { dpsStatus: 'AUTHORIZED', number: 1 });
  const event = await seedCancellationEvent(env.db, world, document!.id, 'PENDING');
  const ctx = await createNeroContext(env.db, { userId: world.owner, companyId: world.company, companyName: 'Empresa Teste' });
  const [link] = await env.db.select().from(s.whatsappLinks).where(eq(s.whatsappLinks.id, ctx.linkId));
  const [inbox] = await env.db.insert(s.whatsappInboxEvents).values({ connectionId: link.connectionId, providerMessageId: randomUUID(), senderId: link.senderId, eventType: 'MESSAGE', messageType: 'text', messageText: 'sim', payload: {} }).returning();
  const [action] = await env.db.insert(s.assistantActions).values({ assistantRunId: ctx.runId, companyId: world.company, userId: world.owner, conversationId: ctx.conversationId,
    toolName: 'propor_operacoes', riskLevel: 'WRITE', status: 'EXECUTED', arguments: {} }).returning();
  const row = { companyId: world.company, userId: world.owner, assistantActionId: action.id, linkId: ctx.linkId, companyLinkId: ctx.companyLinkId,
    conversationId: ctx.conversationId, originInboxEventId: inbox.id };
  return { row, emissionId: emission.id, eventId: event.id, actionId: action.id };
}

describe('migração 0075: nero_nfse_followups', () => {
  it('aceita emissão e cancelamento coerentes; recusa alvo incoerente com o tipo', async () => {
    const { row, emissionId, eventId } = await base();
    await env.db.insert(s.neroNfseFollowups).values({ ...row, kind: 'ISSUE', emissionRequestId: emissionId });
    await env.db.insert(s.neroNfseFollowups).values({ ...row, kind: 'CANCELLATION', documentEventId: eventId });
    const other = await base();
    expect(await failure(env.db.insert(s.neroNfseFollowups).values({ ...other.row, kind: 'CANCELLATION', emissionRequestId: other.emissionId }))).toBe('nero_nfse_followups_target_chk');
    expect(await failure(env.db.insert(s.neroNfseFollowups).values({ ...other.row, kind: 'ISSUE', emissionRequestId: other.emissionId, documentEventId: other.eventId }))).toBe('nero_nfse_followups_target_chk');
    expect(await failure(env.db.insert(s.neroNfseFollowups).values({ ...other.row, kind: 'OTHER', emissionRequestId: other.emissionId }))).toBe('nero_nfse_followups_kind_chk');
  });

  it('status e encerramento andam juntos; outcome fora da lista é recusado', async () => {
    const { row, emissionId } = await base();
    expect(await failure(env.db.insert(s.neroNfseFollowups).values({ ...row, kind: 'ISSUE', emissionRequestId: emissionId, status: 'DONE' }))).toBe('nero_nfse_followups_closed_chk');
    expect(await failure(env.db.insert(s.neroNfseFollowups).values({ ...row, kind: 'ISSUE', emissionRequestId: emissionId, closedAt: new Date() }))).toBe('nero_nfse_followups_closed_chk');
    expect(await failure(env.db.insert(s.neroNfseFollowups).values({ ...row, kind: 'ISSUE', emissionRequestId: emissionId, outcome: 'MAYBE' }))).toBe('nero_nfse_followups_outcome_chk');
    await env.db.insert(s.neroNfseFollowups).values({ ...row, kind: 'ISSUE', emissionRequestId: emissionId, status: 'CANCELED', outcome: 'FAILED', closedAt: new Date() });
  });

  it('falhas não podem ser negativas', async () => {
    const other = await base();
    expect(await failure(env.db.insert(s.neroNfseFollowups).values({ ...other.row, kind: 'ISSUE', emissionRequestId: other.emissionId, failures: -1 }))).toBe('nero_nfse_followups_failures_chk');
  });

  it('um acompanhamento por solicitação; apagar a ação apaga o acompanhamento', async () => {
    const { row, emissionId, actionId } = await base();
    await env.db.insert(s.neroNfseFollowups).values({ ...row, kind: 'ISSUE', emissionRequestId: emissionId });
    expect(await failure(env.db.insert(s.neroNfseFollowups).values({ ...row, kind: 'ISSUE', emissionRequestId: emissionId }))).toBe('nero_nfse_followups_emission_uq');
    await env.db.delete(s.assistantActions).where(eq(s.assistantActions.id, actionId));
    expect(await env.db.select().from(s.neroNfseFollowups).where(eq(s.neroNfseFollowups.emissionRequestId, emissionId))).toHaveLength(0);
  });

  it('um acompanhamento por evento de cancelamento; status fora da lista é recusado', async () => {
    const { row, eventId } = await base();
    await env.db.insert(s.neroNfseFollowups).values({ ...row, kind: 'CANCELLATION', documentEventId: eventId });
    expect(await failure(env.db.insert(s.neroNfseFollowups).values({ ...row, kind: 'CANCELLATION', documentEventId: eventId }))).toBe('nero_nfse_followups_event_uq');
    const other = await base();
    expect(await failure(env.db.insert(s.neroNfseFollowups).values({ ...other.row, kind: 'ISSUE', emissionRequestId: other.emissionId, status: 'LOST', closedAt: new Date() }))).toBe('nero_nfse_followups_status_chk');
  });

  it('apagar a entrada de origem apaga o acompanhamento', async () => {
    const { row, emissionId } = await base();
    await env.db.insert(s.neroNfseFollowups).values({ ...row, kind: 'ISSUE', emissionRequestId: emissionId });
    await env.db.delete(s.whatsappInboxEvents).where(eq(s.whatsappInboxEvents.id, row.originInboxEventId));
    expect(await env.db.select().from(s.neroNfseFollowups).where(eq(s.neroNfseFollowups.emissionRequestId, emissionId))).toHaveLength(0);
  });

  it('a chave composta recusa solicitação e evento de outra empresa', async () => {
    const mine = await base();
    const foreign = await base();
    expect(await failure(env.db.insert(s.neroNfseFollowups).values({ ...mine.row, kind: 'ISSUE', emissionRequestId: foreign.emissionId }))).toBe('nero_nfse_followups_emission_fk');
    expect(await failure(env.db.insert(s.neroNfseFollowups).values({ ...mine.row, kind: 'CANCELLATION', documentEventId: foreign.eventId }))).toBe('nero_nfse_followups_event_fk');
  });
});
