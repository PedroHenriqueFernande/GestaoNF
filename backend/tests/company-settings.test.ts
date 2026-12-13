import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import * as s from '@gestaonf/database/schema';
import { COMPANY_SETTINGS_DEFAULTS, canEditSettings, readCompanySettings } from '../src/companies/company-settings.js';
import { resolveActor } from '../src/permissions/permission-resolver.js';
import { adminContextDatabaseOf, appDatabaseOf, seedMember } from './helpers/crm-test-env.js';
import { createIsolatedDatabase, createWorld, type World } from './nfse-fixtures.js';
import { ConflictException, ForbiddenException } from '@nestjs/common';
import type { DatabaseService } from '../src/database/database.module.js';
import { CompanySettingsService } from '../src/companies/company-settings.service.js';
import { PermissionDeniedException } from '../src/permissions/actor.js';
import { updateCompanySettingsSchema } from '../src/companies/company-settings.schemas.js';
import { updateMeetingSettingsSchema } from '../src/crm/meeting.schemas.js';
import { proposalSettingsSchema } from '../src/crm/proposal.schemas.js';

let env: Awaited<ReturnType<typeof createIsolatedDatabase>>;
let world: World;
beforeAll(async () => { env = await createIsolatedDatabase('company_settings'); world = await createWorld(env.db); });
afterAll(async () => { await env?.drop(); });

describe('leitura única (Spec D2)', () => {
  it('sem linha devolve os padrões e versão 1', async () => {
    expect(await readCompanySettings(env.db, world.company)).toEqual({ ...COMPANY_SETTINGS_DEFAULTS, version: 1 });
  });
  it('os padrões do código são os mesmos das colunas do banco', async () => {
    await env.db.insert(s.companySettings).values({ companyId: world.otherCompany });
    const [row] = await env.db.select().from(s.companySettings).where(eq(s.companySettings.companyId, world.otherCompany));
    expect({ cancelSaleOnNfseCancel: row.cancelSaleOnNfseCancel, accountantXmlAutoSend: row.accountantXmlAutoSend, crmStatusAutomation: row.crmStatusAutomation }).toEqual(COMPANY_SETTINGS_DEFAULTS);
    expect(COMPANY_SETTINGS_DEFAULTS).toEqual({ cancelSaleOnNfseCancel: false, accountantXmlAutoSend: true, crmStatusAutomation: true });
  });
  it('canEdit por campo segue D14', async () => {
    const member = await seedMember(env.db, { accountId: world.actor.accountId, companyId: world.company }, 'MANAGER', ['sales.access', 'sales.nfse_cancel', 'sales.delete', 'fiscal.xml_export', 'agenda.access', 'agenda.settings']);
    const actor = (await resolveActor(appDatabaseOf(env.db).db, member, world.company))!;
    expect(canEditSettings(actor)).toEqual({ cancelSaleOnNfseCancel: false, accountantXmlAutoSend: true, crmStatusAutomation: false });
    expect(canEditSettings(world.actor)).toEqual({ cancelSaleOnNfseCancel: true, accountantXmlAutoSend: true, crmStatusAutomation: true });
  });
});

const service = () => new CompanySettingsService(adminContextDatabaseOf(env.db));

describe('GET/PATCH /company-settings (T1 a T4)', () => {
  it('T1: GET sem linha traz padrões, versão 1, canEdit e contexto', async () => {
    const fresh = await createWorld(env.db);
    const view = await service().get(fresh.company, fresh.owner);
    expect(view).toEqual({ companyId: fresh.company, version: 1, settings: { cancelSaleOnNfseCancel: false, accountantXmlAutoSend: true, crmStatusAutomation: true },
      canEdit: { cancelSaleOnNfseCancel: true, accountantXmlAutoSend: true, crmStatusAutomation: true }, context: { accountingEmailConfigured: false } });
    const reader = await seedMember(env.db, { accountId: fresh.actor.accountId, companyId: fresh.company }, 'COLLABORATOR', ['sales.access']);
    expect((await service().get(fresh.company, reader)).canEdit).toEqual({ cancelSaleOnNfseCancel: false, accountantXmlAutoSend: false, crmStatusAutomation: false });
  });

  it('T2: sem finance.reverse o campo é negado e nada é gravado; o titular grava com versão 2', async () => {
    const fresh = await createWorld(env.db);
    const member = await seedMember(env.db, { accountId: fresh.actor.accountId, companyId: fresh.company }, 'MANAGER', ['sales.access', 'sales.nfse_cancel', 'sales.delete', 'finance.access']);
    await expect(service().update(fresh.company, member, { expectedVersion: 1, cancelSaleOnNfseCancel: true })).rejects.toBeInstanceOf(PermissionDeniedException);
    expect(await env.db.select().from(s.companySettings).where(eq(s.companySettings.companyId, fresh.company))).toHaveLength(0);
    const saved = await service().update(fresh.company, fresh.owner, { expectedVersion: 1, cancelSaleOnNfseCancel: true });
    expect(saved).toMatchObject({ version: 2, settings: { cancelSaleOnNfseCancel: true, accountantXmlAutoSend: true, crmStatusAutomation: true } });
    const [row] = await env.db.select().from(s.companySettings).where(eq(s.companySettings.companyId, fresh.company));
    expect(row.updatedByUserId).toBe(fresh.owner);
  });

  it('T3: versão antiga dá 409; dois PATCH simultâneos com a mesma versão: um 200 e um 409', async () => {
    const fresh = await createWorld(env.db);
    const results = await Promise.allSettled([
      service().update(fresh.company, fresh.owner, { expectedVersion: 1, accountantXmlAutoSend: false }),
      service().update(fresh.company, fresh.owner, { expectedVersion: 1, crmStatusAutomation: false }),
    ]);
    expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1);
    const rejected = results.find(r => r.status === 'rejected') as PromiseRejectedResult;
    expect(rejected.reason).toBeInstanceOf(ConflictException);
    expect((rejected.reason as ConflictException).getResponse()).toMatchObject({ code: 'COMPANY_SETTINGS_CHANGED' });
  });

  it('PATCH sem mudança devolve o atual sem subir a versão', async () => {
    const fresh = await createWorld(env.db);
    const first = await service().update(fresh.company, fresh.owner, { expectedVersion: 1, accountantXmlAutoSend: false });
    const same = await service().update(fresh.company, fresh.owner, { expectedVersion: first.version, accountantXmlAutoSend: false });
    expect(same.version).toBe(first.version);
  });

  it('T4: esquema strict recusa campo desconhecido e corpo sem chave', () => {
    expect(updateCompanySettingsSchema.safeParse({ expectedVersion: 1, outro: true }).success).toBe(false);
    expect(updateCompanySettingsSchema.safeParse({ expectedVersion: 1 }).success).toBe(false);
    expect(updateCompanySettingsSchema.safeParse({ expectedVersion: 0, crmStatusAutomation: true }).success).toBe(false);
    expect(updateCompanySettingsSchema.safeParse({ expectedVersion: 1, crmStatusAutomation: 'sim' }).success).toBe(false);
  });

  it('T4: usuário de outra conta não acessa', async () => {
    const outsider = await createWorld(env.db);
    await expect(service().get(world.company, outsider.owner)).rejects.toBeInstanceOf(ForbiddenException);
  });
});

describe('rotas do CRM sem os campos de automação (Spec D6)', () => {
  it('meeting-settings e proposal-settings recusam os campos removidos e aceitam os que restaram', () => {
    expect(updateMeetingSettingsSchema.safeParse({ expectedVersion: 1, qualifyOpportunityOnMeeting: true }).success).toBe(false);
    expect(proposalSettingsSchema.safeParse({ expectedVersion: 1, winOpportunityOnProposalConversion: true }).success).toBe(false);
    expect(updateMeetingSettingsSchema.safeParse({ expectedVersion: 1, conflictPolicy: 'ALLOW' }).success).toBe(true);
    expect(proposalSettingsSchema.safeParse({ expectedVersion: 1, proposalSentStageId: null }).success).toBe(true);
  });
});
