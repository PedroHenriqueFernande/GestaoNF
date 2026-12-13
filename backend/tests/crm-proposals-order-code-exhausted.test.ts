// backend/tests/crm-proposals-order-code-exhausted.test.ts
// Caracterização do convert HTTP quando as 16 tentativas do código do pedido se esgotam: 409, sem pedido e proposta ACCEPTED.
// Arquivo próprio porque o vi.mock de sales-codes vale para o arquivo inteiro.
import { appDatabaseOf } from './helpers/crm-test-env.js';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import * as s from '@gestaonf/database/schema';
import { setupNeroCrm, type CrmFixture } from './nero-crm-fixture.js';
import { ProposalsService } from '../src/crm/proposals.service.js';
import { resolveActor } from '../src/permissions/permission-resolver.js';
import { companyContext, withContext } from './rls/context-kit.js';

// A fila define os próximos códigos; vazia, volta ao sorteio real.
const { queue } = vi.hoisted(() => ({ queue: [] as string[] }));
vi.mock('../src/sales/sales-codes.js', async (original) => {
  const actual = await original<typeof import('../src/sales/sales-codes.js')>();
  return { ...actual, orderCode: () => queue.shift() ?? actual.orderCode() };
});

let f: CrmFixture;
beforeAll(async () => {
  vi.stubEnv('JWT_SECRET', 'crm-proposals-order-code-exhausted-secret-32');
  f = await setupNeroCrm('crm_proposals_order_code_exhausted');
}, 60_000);
afterAll(async () => { await f?.close(); vi.unstubAllEnvs(); });

describe('convert HTTP com o código do pedido esgotado', () => {
  it('16 colisões seguidas dão 409, sem pedido, e a proposta continua aceita', async () => {
    const first = await f.lead('Iara Código', { email: 'iara@example.test', serviceId: f.service.id });
    queue.push('66666');
    const taken = await f.convertedProposal(first.opportunityId);
    expect(taken.orderCode).toBe('66666');

    const second = await f.lead('Jonas Código', { email: 'jonas@example.test', serviceId: f.service.id });
    const id = await f.acceptedProposal(second.opportunityId);
    const version = await f.proposalVersion(id);
    const actor = await resolveActor(appDatabaseOf(f.db).db, f.seed.ownerId, f.seed.companyId);
    if (!actor) throw new Error('Titular sem acesso à empresa de teste');
    const proposals = withContext(f.app.get(ProposalsService), companyContext(f.seed.companyId, f.seed.ownerId));
    const ctx = { userId: f.seed.ownerId, companyId: f.seed.companyId };

    queue.push(...Array.from({ length: 16 }, () => '66666'));
    const error = await proposals.convert(ctx, id, { expectedVersion: version }, randomUUID(), actor).then(() => null, (e: unknown) => e);
    expect(error).toMatchObject({ status: 409, message: 'Não foi possível reservar um código de pedido; tente novamente' });
    expect(queue).toEqual([]);

    expect(await f.db.select().from(s.sales).where(eq(s.sales.sourceProposalId, id))).toEqual([]);
    const [row] = await f.db.select().from(s.crmProposals).where(eq(s.crmProposals.id, id));
    expect(row).toMatchObject({ status: 'ACCEPTED', version });

    // Com o sorteio livre de novo, a mesma proposta converte normalmente.
    const converted = await proposals.convert(ctx, id, { expectedVersion: version }, randomUUID(), actor);
    expect(converted.saleId).toBeTruthy();
  });
});
