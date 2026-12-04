// TEMPORÁRIO: Etapa 5. Apagar na Task 5.5.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ConflictException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import * as s from '@gestaonf/database/schema';
import type { ProposeResult } from '../src/assistant/actions/action.service.js';
import { updateConfirmedSaleSchema } from '../src/sales/sales.schemas.js';
import { VERSION_CONFLICT_MESSAGE } from '../src/assistant/tools/write-support.js';
import type { ExecutionContext } from '../src/assistant/execution-context.js';
import { setupNeroSales, type Fixture } from './nero-sales-fixture.js';

let f: Fixture;
let nero: ReturnType<Fixture['nero']>;
beforeAll(async () => { f = await setupNeroSales('nero_conc'); nero = f.nero(); }, 60_000);
afterAll(async () => { await f?.close(); });
const propose = (ctx: ExecutionContext, tool: string, args: Record<string, unknown>) => nero.actions.propose(ctx, [{ tool, args }]);
function proposedAction(proposed: ProposeResult) {
  if (!proposed.ok) throw new Error(proposed.cause.message);
  return proposed;
}
const actionId = (proposed: ProposeResult) => proposedAction(proposed).actionId;
const summary = (proposed: ProposeResult) => proposedAction(proposed).summary;
async function confirmedProposal() {
  const link = await f.proposalDraft();
  const draft = await f.row(link.saleId);
  const sale = await f.sales.confirm(await f.actor(), draft.id, { expectedVersion: draft.version, initialReceipts: [] }, 'test:confirm');
  return { ...link, sale };
}

describe('cancelar_venda', () => {
  it('avisa a reabertura da proposta e a reversão da negociação', async () => {
    const { sale, proposalId, opportunityId } = await confirmedProposal();
    const ctx = await f.neroContext();
    const proposed = await propose(ctx, 'cancelar_venda', { numero_pedido: sale.orderCode, motivo: 'Cliente desistiu' });
    expect(summary(proposed)).toMatch(/ · A proposta P-\d{6} volta a ficar aceita e a negociação volta para Qualificado\./);
    expect(await f.row(sale.id)).toMatchObject({ status: 'CONFIRMED', version: sale.version });
    expect((await nero.actions.confirm(actionId(proposed), ctx)).status).toBe('EXECUTED');
    expect(await f.row(sale.id)).toMatchObject({ status: 'CANCELED', version: sale.version + 1 });
    const [proposal] = await f.db.select().from(s.crmProposals).where(eq(s.crmProposals.id, proposalId));
    const [opportunity] = await f.db.select().from(s.crmOpportunities).where(eq(s.crmOpportunities.id, opportunityId));
    expect(proposal.status).toBe('ACCEPTED');
    expect(opportunity.commercialStatus).toBe('QUALIFIED');
  });

  it('reabre a proposta sem prometer reversão da negociação com ganho automático desligado', async () => {
    const ownerCtx = { userId: f.seed.ownerId, companyId: f.seed.companyId };
    const settings = await f.proposals.settings(ownerCtx);
    await f.proposals.updateSettings(ownerCtx, { expectedVersion: settings.version, winOpportunityOnProposalConversion: false });
    try {
      const { sale, proposalId, opportunityId } = await confirmedProposal();
      const ctx = await f.neroContext();
      const proposed = await propose(ctx, 'cancelar_venda', { numero_pedido: sale.orderCode, motivo: 'Cliente desistiu' });
      expect(summary(proposed)).toMatch(/ · A proposta P-\d{6} volta a ficar aceita\./);
      expect(summary(proposed)).not.toContain('Qualificado');
      expect((await nero.actions.confirm(actionId(proposed), ctx)).status).toBe('EXECUTED');
      const [proposal] = await f.db.select().from(s.crmProposals).where(eq(s.crmProposals.id, proposalId));
      const [opportunity] = await f.db.select().from(s.crmOpportunities).where(eq(s.crmOpportunities.id, opportunityId));
      expect(proposal.status).toBe('ACCEPTED');
      expect(opportunity.commercialStatus).toBe('NEW');
    } finally {
      const current = await f.proposals.settings(ownerCtx);
      await f.proposals.updateSettings(ownerCtx, { expectedVersion: current.version, winOpportunityOnProposalConversion: true });
    }
  });

  it('venda sem proposta não ganha linha de CRM', async () => {
    const sale = await f.confirmed();
    const proposed = await propose(await f.neroContext(), 'cancelar_venda', { numero_pedido: sale.orderCode, motivo: 'Erro de lançamento' });
    expect(summary(proposed)).not.toContain('proposta');
  });
});

describe('troca de cliente (D-P8)', () => {
  it.each(['DRAFT', 'CONFIRMED'])('troca o cliente de venda %s editável e mostra a diferença', async (status) => {
    const [other] = await f.db.insert(s.customers).values({ companyId: f.seed.companyId, name: 'Ana Souza' }).returning();
    const sale = status === 'DRAFT' ? await f.draft() : await f.confirmed();
    const ctx = await f.neroContext();
    const proposed = await propose(ctx, 'alterar_venda', { numero_pedido: sale.orderCode, cliente_id: other.id });
    expect(summary(proposed)).toContain('Cliente: Roberto Lima → Ana Souza');
    expect((await nero.actions.confirm(actionId(proposed), ctx)).status).toBe('EXECUTED');
    expect((await f.row(sale.id)).customerId).toBe(other.id);
  });
});

describe('concorrência', () => {
  const ok = (status: string) => ['EXECUTED', 'FAILED'].includes(status);

  it('confirmar_venda × descarte pelo site: exatamente um efeito', async () => {
    const draft = await f.draft();
    const ctx = await f.neroContext();
    const proposed = await propose(ctx, 'confirmar_venda', { numero_pedido: draft.orderCode });
    const actor = await f.actor();
    const [viaNero, site] = await Promise.allSettled([
      nero.actions.confirm(actionId(proposed), ctx),
      f.sales.discardDraft(actor, draft.id, draft.version, 'test'),
    ]);
    if (viaNero.status === 'rejected') throw viaNero.reason;
    expect(ok(viaNero.value.status)).toBe(true);
    if (site.status === 'rejected') expect(site.reason).toBeInstanceOf(ConflictException);
    const confirmed = viaNero.value.status === 'EXECUTED';
    const discarded = site.status === 'fulfilled';
    expect(confirmed !== discarded).toBe(true);
    const row = await f.row(draft.id);
    expect(confirmed ? row?.status : row).toBe(confirmed ? 'CONFIRMED' : undefined);
  });

  it('lote do Nero em rascunho de proposta × nova conversão e × exclusão da proposta: sem deadlock', async () => {
    const { saleId, proposalId } = await f.proposalDraft();
    const sale = await f.row(saleId);
    const ctx = await f.neroContext();
    const proposed = await nero.actions.propose(ctx, [
      { tool: 'alterar_venda', args: { numero_pedido: sale.orderCode, observacoes: 'via Nero' } },
      { tool: 'confirmar_venda', args: { numero_pedido: sale.orderCode } },
    ]);
    const [proposal] = await f.db.select().from(s.crmProposals).where(eq(s.crmProposals.id, proposalId));
    const ownerCtx = { userId: f.seed.ownerId, companyId: f.seed.companyId };
    const actor = await f.actor();
    const [viaNero, converted, removed] = await Promise.allSettled([
      nero.actions.confirm(actionId(proposed), ctx),
      f.proposals.convert(ownerCtx, proposalId, { expectedVersion: proposal.version }, randomUUID(), actor),
      f.proposals.remove(ownerCtx, proposalId),
    ]);
    expect(viaNero).toMatchObject({ status: 'fulfilled', value: { status: 'EXECUTED' } });
    expect(converted).toMatchObject({ status: 'fulfilled', value: { saleId } });
    expect(removed).toMatchObject({ status: 'rejected', reason: expect.any(ConflictException) });
    const [after] = await f.db.select().from(s.crmProposals).where(eq(s.crmProposals.id, proposalId));
    expect(after).toMatchObject({ status: 'CONVERTED', deletedAt: null });
    expect(await f.row(saleId)).toMatchObject({ status: 'CONFIRMED', notes: 'via Nero' });
  });

  it('alterar_venda × Editar venda do site com a mesma versão: um conflito', async () => {
    const sale = await f.confirmed();
    const ctx = await f.neroContext();
    const proposed = await propose(ctx, 'alterar_venda', { numero_pedido: sale.orderCode, observacoes: 'Nero' });
    const actor = await f.actor();
    const input = updateConfirmedSaleSchema.parse({
      ...f.input({ customerId: sale.customerId, soldOn: sale.soldOn, fiscalSeriesId: sale.fiscalSeriesId, notes: 'Site' }),
      items: [{ ...f.input().items[0], id: sale.items[0].id }],
      installments: [{ ...f.input().installments[0], id: sale.installments[0].id }], expectedVersion: sale.version,
    });
    const [viaNero, viaSite] = await Promise.allSettled([
      nero.actions.confirm(actionId(proposed), ctx),
      f.sales.updateConfirmed(actor, sale.id, input, 'test'),
    ]);
    if (viaNero.status === 'rejected') throw viaNero.reason;
    expect(ok(viaNero.value.status)).toBe(true);
    if (viaSite.status === 'rejected') expect(viaSite.reason).toBeInstanceOf(ConflictException);
    const neroWon = viaNero.value.status === 'EXECUTED';
    expect(neroWon !== (viaSite.status === 'fulfilled')).toBe(true);
    if (!neroWon) expect(viaNero.value).toMatchObject({ status: 'FAILED', cause: { message: VERSION_CONFLICT_MESSAGE } });
    expect(await f.row(sale.id)).toMatchObject({ notes: neroWon ? 'Nero' : 'Site', version: sale.version + 1 });
  });

  it('alterar_datas × baixar_recebimento da mesma parcela: serializados, sem erro de lock', async () => {
    const sale = await f.confirmed();
    const ctxA = await f.neroContext(), ctxB = await f.neroContext();
    const dates = await propose(ctxA, 'alterar_datas', { numero_pedido: sale.orderCode, parcela: 1, vencimento: '2030-03-15' });
    const receipt = await propose(ctxB, 'baixar_recebimento', { numero_pedido: sale.orderCode, parcela: 1, valor: '100.00', forma: 'PIX', recebido_em: '2030-01-15' });
    const results = await Promise.all([nero.actions.confirm(actionId(dates), ctxA), nero.actions.confirm(actionId(receipt), ctxB)]);
    expect(results.every((result) => ok(result.status))).toBe(true);
    expect(results.some((result) => result.status === 'EXECUTED')).toBe(true);
    for (const result of results) if (result.status === 'FAILED') expect(result).toMatchObject({ cause: { message: VERSION_CONFLICT_MESSAGE } });
  });
});
