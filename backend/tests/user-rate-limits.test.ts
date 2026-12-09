import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { Module, NotFoundException } from '@nestjs/common';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { AuthModule } from '../src/auth/auth.module.js';
import { ThrottleModule } from '../src/common/throttle.module.js';
import { USER_RATE_LIMITS, type UserLimitedOperation } from '../src/common/rate-limits.js';
import { ReportsController } from '../src/reports/reports.controller.js';
import { ReportsOverviewController } from '../src/reports/reports-overview.controller.js';
import { ReportsReadService } from '../src/reports/reports-read.service.js';
import { ReportsCsvService } from '../src/reports/reports-csv.service.js';
import { ReportsPdfService } from '../src/reports/reports-pdf.service.js';
import { NfseController } from '../src/fiscal/nfse.controller.js';
import { NfsePreviewService } from '../src/fiscal/nfse-preview.service.js';
import { NfseIssuanceService } from '../src/fiscal/nfse-issuance.service.js';
import { NfseDocumentActionsService } from '../src/fiscal/nfse-document-actions.service.js';
import { NfseReadinessService } from '../src/fiscal/nfse-readiness.service.js';
import { NfseXmlExportController } from '../src/fiscal/nfse-xml-export.controller.js';
import { NfseXmlExportService } from '../src/fiscal/nfse-xml-export.service.js';
import { AccountantXmlDeliveryService } from '../src/fiscal/accountant-xml-delivery.service.js';
import { ProposalsController } from '../src/crm/proposals.controller.js';
import { ProposalsService } from '../src/crm/proposals.service.js';
import { ProposalReadService } from '../src/crm/proposal-read.service.js';
import { ProposalDocumentService } from '../src/crm/proposal-document.service.js';
import { createHttpApp, createTestDatabase, seedCompany, seedMember } from './helpers/crm-test-env.js';
import { AUTH_TEST_SECRET, issueTokensAtCurrentVersion } from './helpers/auth-test-kit.js';

const notFound = async () => { throw new NotFoundException('stub'); };

@Module({
  imports: [AuthModule, ThrottleModule],
  controllers: [ReportsController, ReportsOverviewController, NfseController, NfseXmlExportController, ProposalsController],
  providers: [
    { provide: ReportsReadService, useValue: {} },
    { provide: ReportsCsvService, useValue: { create: notFound, createOverview: notFound } },
    { provide: ReportsPdfService, useValue: { create: notFound, createOverview: notFound } },
    { provide: NfsePreviewService, useValue: { create: notFound, get: notFound } },
    { provide: NfseIssuanceService, useValue: { activeDocumentsForPdf: notFound } },
    { provide: NfseDocumentActionsService, useValue: {} },
    { provide: NfseReadinessService, useValue: {} },
    { provide: NfseXmlExportService, useValue: { openDownload: notFound, summary: notFound } },
    { provide: AccountantXmlDeliveryService, useValue: {} },
    { provide: ProposalsService, useValue: {} },
    { provide: ProposalReadService, useValue: {} },
    { provide: ProposalDocumentService, useValue: { pdf: notFound } },
  ],
})
class ExpensiveRoutesFeature {}

let env: Awaited<ReturnType<typeof createTestDatabase>>;
let app: NestFastifyApplication;
let seed: Awaited<ReturnType<typeof seedCompany>>;

beforeAll(async () => {
  vi.stubEnv('JWT_SECRET', AUTH_TEST_SECRET);
  env = await createTestDatabase('user_limits');
  await env.migrate();
  app = await createHttpApp(env.db, ExpensiveRoutesFeature);
}, 90_000);
afterAll(async () => { await app?.close(); await env?.drop(); vi.unstubAllEnvs(); });

async function headersFor(userId: string, companyId: string) {
  const { accessToken } = await issueTokensAtCurrentVersion(app, userId);
  return { authorization: `Bearer ${accessToken}`, 'x-company-id': companyId, 'content-type': 'application/json', 'idempotency-key': randomUUID() };
}

type Route = { method: 'GET' | 'POST'; url: () => string; payload?: object };
const id = () => randomUUID();
const cases: [UserLimitedOperation, Route[]][] = [
  ['report-pdf', [{ method: 'GET', url: () => '/reports/customers/pdf' }, { method: 'GET', url: () => '/reports/overview/customers/pdf?companies=all' }]],
  ['report-csv', [{ method: 'GET', url: () => '/reports/customers.csv' }, { method: 'GET', url: () => '/reports/service-catalog.csv' }, { method: 'GET', url: () => '/reports/overview/customers/csv?companies=all' }]],
  ['nfse-preview', [{ method: 'POST', url: () => `/sales/${id()}/nfse/preview`, payload: {} }]],
  ['nfse-pdf', [{ method: 'GET', url: () => `/fiscal/nfse/previews/${id()}/pdf` }, { method: 'GET', url: () => `/sales/${id()}/nfse/pdf` }]],
  ['xml-export', [{ method: 'GET', url: () => '/fiscal/nfse/xml-export?year=2026&month=11' }]],
  ['proposal-pdf', [{ method: 'GET', url: () => `/crm/proposals/${id()}/pdf` }]],
];

describe('limite por usuário nas rotas caras (Spec Endurecimento E2.5)', () => {
  it.each(cases)('%s: as rotas da operação dividem o mesmo teto; acima dele, 429', async (operation, routes) => {
    seed = await seedCompany(env.db);
    const headers = await headersFor(seed.ownerId, seed.companyId);
    const call = (route: Route) => app.inject({ method: route.method, url: route.url(), headers, ...(route.payload ? { payload: route.payload } : {}) });
    const { maximum } = USER_RATE_LIMITS[operation];
    for (let i = 0; i < maximum; i += 1) expect((await call(routes[i % routes.length])).statusCode, `${operation} #${i + 1}`).not.toBe(429);
    for (const route of routes) {
      const blocked = await call(route);
      expect(blocked.statusCode, `${operation} ${route.url()}`).toBe(429);
      expect(blocked.json()).toMatchObject({ code: 'RATE_LIMITED' });
    }
  }, 60_000);

  it('o teto de um usuário não afeta outro usuário da mesma empresa', async () => {
    seed = await seedCompany(env.db);
    const member = await seedMember(env.db, seed, 'COLLABORATOR', ['reports.access', 'reports.export', 'customers.export']);
    const owner = await headersFor(seed.ownerId, seed.companyId);
    for (let i = 0; i < USER_RATE_LIMITS['report-pdf'].maximum; i += 1) await app.inject({ method: 'GET', url: '/reports/customers/pdf', headers: owner });
    expect((await app.inject({ method: 'GET', url: '/reports/customers/pdf', headers: owner })).statusCode).toBe(429);
    expect((await app.inject({ method: 'GET', url: '/reports/customers/pdf', headers: await headersFor(member, seed.companyId) })).statusCode).not.toBe(429);
  }, 60_000);
});
