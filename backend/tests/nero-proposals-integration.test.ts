// backend/tests/nero-proposals-integration.test.ts
// Nero propostas ponta a ponta no ActionService: ensaio e recusa, concorrência, duas empresas, auditoria, logs e confirmar_venda (Spec seções 7, 10, 14 e 15).
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Logger } from '@nestjs/common';
import { and, eq } from 'drizzle-orm';
import * as s from '@gestaonf/database/schema';
import { operationKey, type ProposeResult } from '../src/assistant/actions/action.service.js';
import type { ExecutionContext } from '../src/assistant/execution-context.js';
import { setupNeroCrm, type CrmFixture } from './nero-crm-fixture.js';

let f: CrmFixture;
let nero: ReturnType<CrmFixture['nero']>;
beforeAll(async () => {
  vi.stubEnv('JWT_SECRET', 'nero-proposals-integration-secret-32chars');
  f = await setupNeroCrm('nero_proposals_integration');
  nero = f.nero();
}, 60_000);
afterAll(async () => { await f?.close(); vi.unstubAllEnvs(); });

const plain = <T>(value: T): T => JSON.parse(JSON.stringify(value).replace(/\u00a0/g, ' '));
function proposed(result: ProposeResult) {
  if (!result.ok) throw new Error(`${result.cause.kind}: ${result.cause.message} ${JSON.stringify(result.cause.fields)}`);
  return { ...result, summary: plain(result.summary) };
}
function refused(result: ProposeResult) {
  if (result.ok) throw new Error(`A proposta deveria falhar, mas gerou: ${result.summary}`);
  return result.cause;
}
const one = (ctx: ExecutionContext, tool: string, args: Record<string, unknown>) => nero.propose(ctx, [{ tool, args }]);
const codeOf = async (id: string) => `P-${String((await f.db.select().from(s.crmProposals).where(eq(s.crmProposals.id, id)))[0].proposalNumber).padStart(6, '0')}`;
const salesOf = (proposalId: string) => f.db.select().from(s.sales).where(eq(s.sales.sourceProposalId, proposalId));

describe('ensaio e recusa (testes 3 e 10)', () => {
  it('proposta para cliente sem negociação recusada pelo usuário não deixa proposta, lead, entrada nem negociação', async () => {
    const [customer] = await f.db.insert(s.customers).values({ companyId: f.seed.companyId, name: 'Ari Recusa', email: 'ari@example.test' }).returning();
    const ctx = await f.neroContext();
    const result = proposed(await one(ctx, 'criar_proposta', { cliente_id: customer.id, itens: [{ servico_id: f.service.id }] }));
    await nero.actions.reject(result.actionId, ctx.conversationId, ctx.userId);
    expect(await nero.actions.confirm(result.actionId, ctx)).toMatchObject({ status: 'NOT_PENDING' });
    expect(await f.db.select().from(s.crmProposals).where(eq(s.crmProposals.customerId, customer.id))).toHaveLength(0);
    expect(await f.db.select().from(s.crmContacts).where(eq(s.crmContacts.customerId, customer.id))).toHaveLength(0);
    expect(await f.db.select().from(s.crmLeadEntries).where(eq(s.crmLeadEntries.sourceEventId, operationKey(result.actionId, 0)))).toHaveLength(0);
  });

  it('conversão recusada pelo usuário não cria pedido', async () => {
    const lead = await f.lead('Bea Recusa Pedido', { email: 'bea@example.test', serviceId: f.service.id });
    const id = await f.acceptedProposal(lead.opportunityId);
    const ctx = await f.neroContext();
    const result = proposed(await one(ctx, 'converter_proposta', { proposta_id: id }));
    await nero.actions.reject(result.actionId, ctx.conversationId, ctx.userId);
    expect(await nero.actions.confirm(result.actionId, ctx)).toMatchObject({ status: 'NOT_PENDING' });
    expect(await salesOf(id)).toHaveLength(0);
    expect((await f.db.select().from(s.crmProposals).where(eq(s.crmProposals.id, id)))[0].status).toBe('ACCEPTED');
  });
});

describe('concorrência da conversão (seção 10)', () => {
  it('duas confirmações simultâneas para a mesma proposta: só uma cria pedido; a outra é recusada com o número (3 rodadas)', async () => {
    // Repetido para aumentar a chance de sobreposição real das duas transações.
    for (const round of [1, 2, 3]) {
      const lead = await f.lead(`Caco Concorrente ${round}`, { email: `caco${round}@example.test`, serviceId: f.service.id });
      const id = await f.acceptedProposal(lead.opportunityId);
      const [ctxA, ctxB] = await Promise.all([f.neroContext(), f.neroContext()]);
      const [pa, pb] = [proposed(await one(ctxA, 'converter_proposta', { proposta_id: id })), proposed(await one(ctxB, 'converter_proposta', { proposta_id: id }))];
      const results = await Promise.all([nero.actions.confirm(pa.actionId, ctxA), nero.actions.confirm(pb.actionId, ctxB)]);
      expect(results.map((item) => item.status).sort(), `rodada ${round}`).toEqual(['EXECUTED', 'FAILED']);
      const [sale] = await salesOf(id);
      expect(results.find((item) => item.status === 'FAILED'), `rodada ${round}`).toMatchObject({ cause: { kind: 'CONFLICT', message: `A proposta ${await codeOf(id)} já tem o pedido ${sale.orderCode} (rascunho). Use esse pedido.` } });
      expect(await salesOf(id), `rodada ${round}`).toHaveLength(1);
    }
  });
});

describe('duas empresas no mesmo número (INV-2, teste 15)', () => {
  it('ids de outra empresa nas operações falham com as mensagens do domínio', async () => {
    const other = await f.secondCompany('Filial Integração');
    const [otherService] = await f.db.insert(s.services).values({ companyId: other, name: 'Consultoria', suggestedUnitPrice: '1000.00' }).returning();
    const [otherCustomer] = await f.db.insert(s.customers).values({ companyId: other, name: 'Cliente da Filial' }).returning();
    const there = await f.lead('Dora Filial', { email: 'dora@filial.test', companyId: other, serviceId: otherService.id });
    const theirProposal = await f.acceptedProposal(there.opportunityId, { companyId: other, items: [{ serviceId: otherService.id, quantity: '1.0000', unitPrice: '1000.00' }] });
    const here = await f.lead('Dora Matriz', { email: 'dora@matriz.test', serviceId: f.service.id });
    const ctx = await f.neroContext({ companyCount: 2 });
    const item = [{ servico_id: f.service.id }];
    expect(refused(await one(ctx, 'criar_proposta', { negociacao_id: there.opportunityId, itens: item })).message).toBe('Negociação não encontrada');
    expect(refused(await one(ctx, 'criar_proposta', { cliente_id: otherCustomer.id, itens: item })).message).toBe('Cliente inválido ou inativo');
    expect(refused(await one(ctx, 'criar_proposta', { negociacao_id: here.opportunityId, cliente_id: otherCustomer.id, itens: item })).message).toBe('Selecione um cliente ativo desta empresa');
    expect(refused(await one(ctx, 'criar_proposta', { negociacao_id: here.opportunityId, itens: [{ servico_id: otherService.id }] })).message).toBe('Serviço inválido ou inativo');
    for (const tool of ['registrar_aceite', 'registrar_recusa', 'converter_proposta']) {
      expect(refused(await one(ctx, tool, { proposta_id: theirProposal })).message).toBe('Proposta não encontrada');
    }
  });
});

describe('auditoria e logs (seção 14, critério 15)', () => {
  it('criar, aceitar, recusar e converter pelo Nero: ator NERO, quem pediu, referência da operação; logs só com ids', async () => {
    const spy = vi.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    try {
      const lead = await f.lead('Elis Auditoria', { email: 'elis@example.test', phone: '11933330000', serviceId: f.service.id });
      await f.configureSentStage(lead.opportunityId);
      const ctx = await f.neroContext();
      const created = proposed(await one(ctx, 'criar_proposta', { negociacao_id: lead.opportunityId, itens: [{ servico_id: f.service.id }] }));
      expect(await nero.actions.confirm(created.actionId, ctx)).toMatchObject({ status: 'EXECUTED' });
      const createKey = operationKey(created.actionId, 0);
      const [proposal] = await f.db.select().from(s.crmProposals).where(eq(s.crmProposals.opportunityId, lead.opportunityId));
      const createdActivities = await f.db.select().from(s.crmActivities).where(eq(s.crmActivities.proposalId, proposal.id));
      expect(createdActivities.map((row) => row.kind).sort()).toEqual(['PROPOSAL_CREATED', 'PROPOSAL_SENT']);
      for (const row of createdActivities) {
        expect(row).toMatchObject({ actorType: 'NERO', actorUserId: f.seed.ownerId, causeReference: `nero:${createKey}` });
      }
      const [linked] = await f.db.select().from(s.crmActivities).where(and(eq(s.crmActivities.contactId, lead.leadId), eq(s.crmActivities.kind, 'CUSTOMER_LINKED')));
      expect(linked).toMatchObject({ actorType: 'NERO', causeReference: `nero:${createKey}` });
      const [stage] = await f.db.select().from(s.crmActivities).where(and(eq(s.crmActivities.opportunityId, lead.opportunityId), eq(s.crmActivities.kind, 'STAGE_CHANGED')));
      expect(stage).toMatchObject({ actorType: 'NERO', causeReference: `proposal:${proposal.id}` });

      const accepted = proposed(await one(ctx, 'registrar_aceite', { proposta_id: proposal.id }));
      expect(await nero.actions.confirm(accepted.actionId, ctx)).toMatchObject({ status: 'EXECUTED' });
      const activityOf = async (proposalId: string, kind: string) => {
        const [row] = await f.db.select().from(s.crmActivities).where(and(eq(s.crmActivities.proposalId, proposalId), eq(s.crmActivities.kind, kind)));
        return row;
      };
      expect(await activityOf(proposal.id, 'PROPOSAL_ACCEPTED')).toMatchObject({ actorType: 'NERO', actorUserId: f.seed.ownerId, causeReference: `nero:${operationKey(accepted.actionId, 0)}` });
      const converted = proposed(await one(ctx, 'converter_proposta', { proposta_id: proposal.id }));
      expect(await nero.actions.confirm(converted.actionId, ctx)).toMatchObject({ status: 'EXECUTED' });
      expect(await activityOf(proposal.id, 'PROPOSAL_SALE_DRAFT_CREATED')).toMatchObject({ actorType: 'NERO', actorUserId: f.seed.ownerId, causeReference: `nero:${operationKey(converted.actionId, 0)}` });
      const [sale] = await salesOf(proposal.id);
      const second = await f.proposal(lead.opportunityId);
      const declined = proposed(await one(ctx, 'registrar_recusa', { proposta_id: second, motivo: 'Prazo longo' }));
      expect(await nero.actions.confirm(declined.actionId, ctx)).toMatchObject({ status: 'EXECUTED' });
      expect(await activityOf(second, 'PROPOSAL_DECLINED')).toMatchObject({ actorType: 'NERO', actorUserId: f.seed.ownerId, causeReference: `nero:${operationKey(declined.actionId, 0)}` });
      const events = await f.db.select().from(s.crmProposalEvents).where(eq(s.crmProposalEvents.proposalId, proposal.id));
      expect(events.map((event) => event.eventType).sort()).toEqual(['ACCEPTED', 'CREATED', 'SALE_DRAFT_CREATED', 'SENT']);
      for (const event of events) expect(event).toMatchObject({ actorType: 'NERO', actorUserId: f.seed.ownerId });

      const logs = spy.mock.calls.map(([payload]) => payload)
        .filter((payload): payload is Record<string, unknown> => typeof payload === 'object' && payload !== null && String((payload as { event?: unknown }).event).startsWith('nero_crm_proposal_'));
      expect(logs.map((payload) => payload.event)).toEqual(['nero_crm_proposal_created', 'nero_crm_proposal_accepted', 'nero_crm_proposal_converted', 'nero_crm_proposal_declined']);
      expect(logs[0]).toMatchObject({ companyId: f.seed.companyId, userId: f.seed.ownerId, proposalId: proposal.id, actionId: created.actionId });
      expect(logs[2]).toMatchObject({ proposalId: proposal.id, saleId: sale.id });
      expect(logs[3]).toMatchObject({ proposalId: second });
      const text = JSON.stringify(logs);
      for (const personal of ['Elis Auditoria', 'elis@example.test', '11933330000', 'Prazo longo']) expect(text).not.toContain(personal);
    } finally {
      spy.mockRestore();
      await f.clearSentStage();
    }
  });
});

describe('confirmar_venda do rascunho convertido (teste 11, critério 10)', () => {
  it('o resumo avisa que a proposta passa a convertida e a confirmação converte', async () => {
    const lead = await f.lead('Fred Confirma', { email: 'fred@example.test', serviceId: f.service.id });
    const id = await f.acceptedProposal(lead.opportunityId);
    const code = await codeOf(id);
    const ctx = await f.neroContext();
    const converted = proposed(await one(ctx, 'converter_proposta', { proposta_id: id }));
    expect(await nero.actions.confirm(converted.actionId, ctx)).toMatchObject({ status: 'EXECUTED' });
    const [sale] = await salesOf(id);
    await f.db.update(s.sales).set({ soldOn: '2030-01-10' }).where(eq(s.sales.id, sale.id));
    await f.db.insert(s.saleInstallments).values({ companyId: f.seed.companyId, saleId: sale.id, number: 1, paymentMethod: 'PIX', amount: sale.totalAmount, dueOn: '2030-02-10' });
    const confirm = proposed(await one(ctx, 'confirmar_venda', { numero_pedido: sale.orderCode }));
    expect(confirm.summary).toContain(`A proposta ${code} passa a convertida`);
    expect(await nero.actions.confirm(confirm.actionId, ctx)).toMatchObject({ status: 'EXECUTED' });
    expect((await f.db.select().from(s.crmProposals).where(eq(s.crmProposals.id, id)))[0].status).toBe('CONVERTED');
  });
});
