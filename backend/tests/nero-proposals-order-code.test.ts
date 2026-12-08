// backend/tests/nero-proposals-order-code.test.ts
// Colisão do código do pedido na conversão pelo Nero: repetida em savepoint, sem abortar a transação do lote (Spec D13, teste 10).
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import * as s from '@gestaonf/database/schema';
import { setupNeroCrm, type CrmFixture } from './nero-crm-fixture.js';

// Só o sorteio do código do pedido é controlado: a fila define os próximos códigos; vazia, volta ao sorteio real.
const { queue } = vi.hoisted(() => ({ queue: [] as string[] }));
vi.mock('../src/sales/sales-codes.js', async (original) => {
  const actual = await original<typeof import('../src/sales/sales-codes.js')>();
  return { ...actual, orderCode: () => queue.shift() ?? actual.orderCode() };
});

let f: CrmFixture;
beforeAll(async () => {
  vi.stubEnv('JWT_SECRET', 'nero-proposals-order-code-secret-32chars');
  f = await setupNeroCrm('nero_proposals_order_code');
}, 60_000);
afterAll(async () => { await f?.close(); vi.unstubAllEnvs(); });

describe('colisão do código do pedido na conversão', () => {
  it('ensaio e confirmação repetem o sorteio no savepoint e gravam com o código livre', async () => {
    const first = await f.lead('Gina Código', { email: 'gina@example.test', serviceId: f.service.id });
    queue.push('55555');
    const taken = await f.convertedProposal(first.opportunityId);
    expect(taken.orderCode).toBe('55555');

    const second = await f.lead('Hilda Código', { email: 'hilda@example.test', serviceId: f.service.id });
    const id = await f.acceptedProposal(second.opportunityId);
    const nero = f.nero();
    const ctx = await f.neroContext();
    queue.push('55555', '55556');
    const result = await nero.propose(ctx, [{ tool: 'converter_proposta', args: { proposta_id: id } }]);
    expect(result.ok).toBe(true);
    queue.push('55555', '55557');
    const confirmed = result.ok ? await nero.actions.confirm(result.actionId, ctx) : null;
    expect(confirmed).toMatchObject({ status: 'EXECUTED', labels: [expect.stringContaining('Rascunho do pedido 55557 criado da proposta')] });
    const [sale] = await f.db.select().from(s.sales).where(eq(s.sales.sourceProposalId, id));
    expect(sale.orderCode).toBe('55557');
    expect(queue).toEqual([]);
  });
});
