// backend/tests/rls/nfse-worker-system.test.ts
// Spec RLS 05: worker de NFS-e com RLS nas tabelas fiscais (T-N1, T-N2 e T-N10).
import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { eq, inArray } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as s from '@gestaonf/database/schema';
import type { NfseEventProcessorService } from '../../src/fiscal/nfse-event-processor.service.js';
import type { NfseProcessorService } from '../../src/fiscal/nfse-processor.service.js';
import type { SaleNfseCancellationService } from '../../src/sales/sale-nfse-cancellation.service.js';
import { recordAppQueries } from '../helpers/crm-test-env.js';
import { createConfirmedSale, createIsolatedDatabase, createWorld, fiscalServices, nfseWorkerOf, saleCancellationService, seedCancellationEvent, seedEmission, sefinStub, setCompanySetting, type NationalCall, type SefinRequest } from '../nfse-fixtures.js';
import { asCompany } from './context-kit.js';
import { appFiscalServices, emitAsApp } from './fiscal-seed.js';
import { simulateCompanyRls } from './simulated-rls.js';

let env: Awaited<ReturnType<typeof createIsolatedDatabase>>;
beforeAll(async () => { env = await createIsolatedDatabase('rls_nfse_worker'); }, 90_000);
afterAll(async () => { await env?.drop(); });

const FISCAL_RLS = ['nfse_dps', 'nfse_document_events', 'nfse_documents', 'nfse_events', 'nfse_emission_requests'];
const protect = async () => { for (const table of FISCAL_RLS) await simulateCompanyRls(env.client, table); };

describe('T-N2 (Spec 05, R3): UNKNOWN reagenda a reconciliação na empresa', () => {
  it('DPS e evento em UNKNOWN ganham next_action_at; o outbox fica PENDING sem o erro genérico', async () => {
    const w = await createWorld(env.db);
    const sale = await createConfirmedSale(env.db, w);
    const { dps } = await seedEmission(env.db, w, sale, { dpsStatus: 'UNKNOWN', number: 1 });
    const { document } = await seedEmission(env.db, w, sale, { dpsStatus: 'AUTHORIZED', number: 2 });
    const event = await seedCancellationEvent(env.db, w, document!.id, 'UNKNOWN');
    const jobs = await env.db.insert(s.integrationOutbox).values([
      { topic: 'nfse.process', aggregateId: dps.id, payload: { companyId: w.company, dpsId: dps.id } },
      { topic: 'nfse.event', aggregateId: event.id, payload: { companyId: w.company, eventId: event.id } },
    ]).returning({ id: s.integrationOutbox.id });
    await protect();
    const unknown = vi.fn(async () => 'UNKNOWN' as const);
    const worker = nfseWorkerOf(env.db, { processor: { process: unknown } as unknown as NfseProcessorService,
      events: { process: unknown } as unknown as NfseEventProcessorService }, {} as SaleNfseCancellationService);
    const before = Date.now();
    await worker.dispatchOne();
    await worker.dispatchOne();
    expect(unknown).toHaveBeenCalledTimes(2);
    const [d] = await env.db.select({ at: s.nfseDps.nextActionAt }).from(s.nfseDps).where(eq(s.nfseDps.id, dps.id));
    const [e] = await env.db.select({ at: s.nfseDocumentEvents.nextActionAt }).from(s.nfseDocumentEvents).where(eq(s.nfseDocumentEvents.id, event.id));
    expect(d.at?.getTime()).toBeGreaterThan(before);
    expect(e.at?.getTime()).toBeGreaterThan(before);
    const states = await env.db.select({ state: s.integrationOutbox.state, lastError: s.integrationOutbox.lastError })
      .from(s.integrationOutbox).where(inArray(s.integrationOutbox.id, jobs.map((j) => j.id)));
    expect(states).toEqual([{ state: 'PENDING', lastError: null }, { state: 'PENDING', lastError: null }]);
  });
});

describe('T-N1 (Spec 05, R1 e R2): claim e alertas no system', () => {
  it('a varredura acha A e B com RLS nas tabelas fiscais; cada descarte fica na sua empresa; a FAILED concluída é encerrada', async () => {
    const seeded: Array<{ company: string; unknown: string; ready: string; doneJob: string }> = [];
    let first: Awaited<ReturnType<typeof createWorld>> | undefined;
    for (const _ of [1, 2]) {
      const w = await createWorld(env.db);
      first ??= w;
      const sale = await createConfirmedSale(env.db, w);
      const { dps: unknown } = await seedEmission(env.db, w, sale, { dpsStatus: 'UNKNOWN', number: 1 }); // DPS_UNKNOWN_EXHAUSTED (next_action_at nulo)
      const { dps: ready } = await seedEmission(env.db, w, sale, { dpsStatus: 'READY', number: 2 });     // descarte D14
      const { dps: done } = await seedEmission(env.db, w, sale, { dpsStatus: 'AUTHORIZED', number: 3 }); // FAILED que deve ser encerrada
      const [, doneJob] = await env.db.insert(s.integrationOutbox).values([
        { topic: 'nfse.process', aggregateId: ready.id, state: 'FAILED', payload: { companyId: w.company, dpsId: ready.id } },
        { topic: 'nfse.process', aggregateId: done.id, state: 'FAILED', payload: { companyId: w.company, dpsId: done.id } },
      ]).returning({ id: s.integrationOutbox.id });
      seeded.push({ company: w.company, unknown: unknown.id, ready: ready.id, doneJob: doneJob.id });
    }
    await protect();
    const worker = nfseWorkerOf(env.db, fiscalServices(env.db, first!), saleCancellationService(env.db));
    const alerts = await worker.scanAlerts(new Date());
    const companies = seeded.map((x) => x.company).sort();
    expect(alerts.filter((a) => a.condition === 'DPS_UNKNOWN_EXHAUSTED').map((a) => a.companyId).sort()).toEqual(companies);
    const ready = await env.db.select({ status: s.nfseDps.status, companyId: s.nfseDps.companyId }).from(s.nfseDps)
      .where(inArray(s.nfseDps.id, seeded.map((x) => x.ready)));
    expect(ready.map((r) => r.status)).toEqual(['REJECTED', 'REJECTED']);
    expect(ready.map((r) => r.companyId).sort()).toEqual(companies);
    const done = await env.db.select({ state: s.integrationOutbox.state }).from(s.integrationOutbox)
      .where(inArray(s.integrationOutbox.id, seeded.map((x) => x.doneJob)));
    expect(done.map((r) => r.state)).toEqual(['COMPLETED', 'COMPLETED']);
  });

  it('as cinco condições de alerta e o descarte em A e B; o claim pega A e B; o app não toca o outbox', async () => {
    const companies: string[] = [], archiveJobs: string[] = [];
    for (const _ of [1, 2]) {
      const w = await createWorld(env.db); companies.push(w.company);
      const sale = await createConfirmedSale(env.db, w);
      await seedEmission(env.db, w, sale, { dpsStatus: 'UNKNOWN', number: 1 });                        // DPS_UNKNOWN_EXHAUSTED e DPS_STALE
      const { dps: ready } = await seedEmission(env.db, w, sale, { dpsStatus: 'READY', number: 2 });  // descarte D14 (e DPS_STALE)
      const { document } = await seedEmission(env.db, w, sale, { dpsStatus: 'AUTHORIZED', number: 3 });
      await seedCancellationEvent(env.db, w, document!.id, 'UNKNOWN');                                // EVENT_STALE
      const { document: d2 } = await seedEmission(env.db, w, sale, { dpsStatus: 'AUTHORIZED', number: 4 });
      const registered = await seedCancellationEvent(env.db, w, d2!.id, 'REGISTERED');
      await env.client`update nfse_document_events set cancel_sale = true, sale_effect = null, processed_at = now() where id = ${registered.id}`; // SALE_EFFECT_STUCK
      await env.client`insert into integration_outbox (topic, aggregate_id, state, payload)
        values ('nfse.process', ${ready.id}, 'FAILED', ${JSON.stringify({ companyId: w.company, dpsId: ready.id })}::jsonb)`;  // OUTBOX_FAILED
      const [job] = await env.client`insert into integration_outbox (topic, payload)
        values ('nfse.archive', ${JSON.stringify({ companyId: w.company, documentId: document!.id })}::jsonb) returning id`;
      archiveJobs.push(job.id);
    }
    await protect();
    // Isola o caso: jobs nfse.* pendentes de outros casos do arquivo (ex.: reagendados pelo T-N2) não podem ser reivindicados antes dos de A e B.
    await env.client`update integration_outbox set state = 'COMPLETED', completed_at = now()
      where topic like 'nfse.%' and state in ('PENDING', 'PUBLISHED') and not (id = any(${archiveJobs}::uuid[]))`;
    const discarded: string[] = [], archived: string[] = [];
    const processor = { discardUnsentDps: async (company: string) => { discarded.push(company); }, archive: async (company: string) => { archived.push(company); } };
    const worker = nfseWorkerOf(env.db, { processor: processor as unknown as NfseProcessorService, events: {} as NfseEventProcessorService }, {} as SaleNfseCancellationService);
    const recorder = recordAppQueries(env.db);
    let alerts: Awaited<ReturnType<typeof worker.scanAlerts>>;
    try {
      alerts = await worker.scanAlerts(new Date(Date.now() + 3_600_000));
      await worker.dispatchOne(); await worker.dispatchOne();
    } finally { recorder.stop(); }
    const sorted = [...companies].sort();
    // O banco é compartilhado com os outros casos do arquivo: só contam as empresas deste caso.
    const by = (condition: string) => [...new Set(alerts.filter((a) => a.condition === condition && companies.includes(a.companyId)).map((a) => a.companyId))].sort();
    for (const condition of ['DPS_UNKNOWN_EXHAUSTED', 'DPS_STALE', 'EVENT_STALE', 'OUTBOX_FAILED', 'SALE_EFFECT_STUCK']) expect(by(condition), condition).toEqual(sorted);
    expect([...discarded].sort()).toEqual(sorted);
    expect([...archived].sort()).toEqual(sorted);
    expect(recorder.queries.filter((q) => /integration_outbox/.test(q.query))).toEqual([]);
    const rows = await env.client`select state, attempts from integration_outbox where id = any(${archiveJobs}::uuid[])`;
    expect(rows.map((r) => ({ state: r.state, attempts: r.attempts }))).toEqual([{ state: 'COMPLETED', attempts: 1 }, { state: 'COMPLETED', attempts: 1 }]);
  });

  it('o claim e as transições do outbox não passam pelo app', async () => {
    const w = await createWorld(env.db);
    const [job] = await env.db.insert(s.integrationOutbox).values({ topic: 'nfse.archive', payload: { companyId: w.company, documentId: randomUUID() } })
      .returning({ id: s.integrationOutbox.id });
    const archive = vi.fn(async () => undefined);
    const worker = nfseWorkerOf(env.db, { processor: { archive } as unknown as NfseProcessorService, events: {} as NfseEventProcessorService },
      {} as SaleNfseCancellationService);
    const recorder = recordAppQueries(env.db);
    try { await worker.dispatchOne(); } finally { recorder.stop(); }
    expect(archive).toHaveBeenCalledWith(w.company, expect.any(String));
    expect(recorder.queries.filter((q) => /integration_outbox/.test(q.query))).toEqual([]);
    const [row] = await env.db.select({ state: s.integrationOutbox.state }).from(s.integrationOutbox).where(eq(s.integrationOutbox.id, job.id));
    expect(row.state).toBe('COMPLETED');
  });
});

describe('T-N2, parte I7 (Spec 05): nenhuma trava presa durante a chamada à SEFIN', () => {
  it('com o worker real, a série e a DPS ficam livres na chamada; o resultado é DPS AUTHORIZED e o arquivamento da empresa', async () => {
    const w = await createWorld(env.db);
    const sale = await createConfirmedSale(env.db, w);
    const calls: SefinRequest[] = [];
    const probes: string[] = [];
    let dpsId = '';
    const call: NationalCall = async (request) => {
      if (request.method === 'POST' && request.path === '/nfse') {
        // Pelo administrador, noutra conexão: se o worker segurasse a série ou a DPS, o NOWAIT falharia com 55P03.
        await env.client`select id from nfse_series where id = ${w.series.id} for update nowait`;
        await env.client`select id from nfse_dps where id = ${dpsId} for update nowait`;
        probes.push(request.path);
      }
      return sefinStub(calls)(request);
    };
    const svc = appFiscalServices(env.db, w, call);
    const emission = await emitAsApp(svc, w, sale.id);
    dpsId = (await env.db.select({ id: s.nfseDps.id }).from(s.nfseDps).where(eq(s.nfseDps.emissionId, emission.id)))[0].id;
    // Isola o caso: itens nfse.* pendentes de outros casos do arquivo não podem ser reivindicados antes do desta emissão.
    await env.client`update integration_outbox set state = 'COMPLETED', completed_at = now()
      where topic like 'nfse.%' and state in ('PENDING', 'PUBLISHED') and not (topic = 'nfse.process' and aggregate_id = ${dpsId})`;
    const worker = nfseWorkerOf(env.db, { processor: svc.processor, events: svc.events }, saleCancellationService(env.db));
    await worker.dispatchOne();
    expect(probes).toEqual(['/nfse']);
    const [dps] = await env.db.select({ status: s.nfseDps.status }).from(s.nfseDps).where(eq(s.nfseDps.id, dpsId));
    expect(dps.status).toBe('AUTHORIZED');
    const archive = await env.client`select payload->>'companyId' as company from integration_outbox where topic = 'nfse.archive' and state = 'PENDING' and payload->>'companyId' = ${w.company}`;
    expect(archive).toEqual([{ company: w.company }]);
  });
});

describe('T-N10 (Spec 05, I5): o payload do outbox sempre carrega a empresa do recurso', () => {
  it('os seis pontos de INSERT, em A e B, gravam payload.companyId igual à empresa do recurso nos quatro tópicos', async () => {
    const [{ t0 }] = await env.client`select clock_timestamp() as t0`;
    const worlds = [await createWorld(env.db), await createWorld(env.db)];
    for (const w of worlds) {
      await setCompanySetting(env.db, w.company, { cancelSaleOnNfseCancel: true });
      const svc = appFiscalServices(env.db, w, sefinStub([]));
      const owner = <T>(fn: () => PromiseLike<T>) => asCompany(w.company, w.owner, fn);
      const job = <T>(fn: () => PromiseLike<T>) => asCompany(w.company, null, fn);
      const dpsOf = async (emissionId: string) => (await env.db.select().from(s.nfseDps).where(eq(s.nfseDps.emissionId, emissionId)))[0];
      const cancel = (documentId: string) => owner(() => svc.actions.requestCancellation(w.company, w.owner, documentId, randomUUID(), { reasonCode: '1', reasonText: 'Erro de digitação no valor', cancelSale: true }));

      // nfse-issuance:99 (emissão), nfse-issuance:173 (reconciliação da DPS), nfse-processor:244 (arquivo), nfse-document-actions:73 e nfse-event-processor:150 (cancelamento com efeito na venda).
      const first = await emitAsApp(svc, w, (await createConfirmedSale(env.db, w)).id);
      const dps1 = await dpsOf(first.id);
      await owner(() => svc.issuance.resume(w.company, w.owner, dps1.id));
      expect(await job(() => svc.processor.process(w.company, dps1.id))).toBe('DONE');
      const [document1] = await env.db.select().from(s.nfseDocuments).where(eq(s.nfseDocuments.dpsId, dps1.id));
      const event1 = await cancel(document1.id);
      expect(await job(() => svc.events.process(w.company, event1.id))).toBe('DONE');

      // nfse-document-actions:139 (reconciliação do evento) numa segunda nota, com o cancelamento ainda por processar.
      const second = await emitAsApp(svc, w, (await createConfirmedSale(env.db, w)).id);
      const dps2 = await dpsOf(second.id);
      expect(await job(() => svc.processor.process(w.company, dps2.id))).toBe('DONE');
      const [document2] = await env.db.select().from(s.nfseDocuments).where(eq(s.nfseDocuments.dpsId, dps2.id));
      const event2 = await cancel(document2.id);
      await owner(() => svc.actions.reconcileEvent(w.company, w.owner, event2.id));
      expect(await job(() => svc.events.process(w.company, event2.id))).toBe('DONE');
    }
    const companies = worlds.map((w) => w.company);
    const rows = await env.client`
      select o.topic, o.payload->>'companyId' as payload_company, coalesce(d.company_id, e.company_id, doc.company_id)::text as resource_company
      from integration_outbox o
      left join nfse_dps d on d.id = o.aggregate_id
      left join nfse_document_events e on e.id = o.aggregate_id
      left join nfse_documents doc on doc.id = o.aggregate_id
      where o.topic like 'nfse.%' and o.created_at >= ${t0} and o.payload->>'companyId' = any(${companies}::text[])`;
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) expect(row.payload_company, row.topic).toBe(row.resource_company);
    expect([...new Set(rows.map((row) => row.topic))].sort()).toEqual(['nfse.archive', 'nfse.event', 'nfse.process', 'nfse.sale_cancel']);
    // Os seis pontos de INSERT, por empresa: process = emissão ×2 + reconciliação de DPS; archive = 2 notas; event = 2 pedidos + reconciliação; sale_cancel = 2 efeitos.
    for (const company of companies) {
      const counts = Object.fromEntries(['nfse.process', 'nfse.archive', 'nfse.event', 'nfse.sale_cancel'].map((topic) => [topic, rows.filter((row) => row.payload_company === company && row.topic === topic).length]));
      expect(counts).toEqual({ 'nfse.process': 3, 'nfse.archive': 2, 'nfse.event': 3, 'nfse.sale_cancel': 2 });
    }
  });
});
