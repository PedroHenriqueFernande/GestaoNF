// backend/tests/rls/rls-catalog.test.ts
import type { TransactionSql } from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDatabase } from '../helpers/crm-test-env.js';
import { PENDING_LIMIT, RLS_CATALOG } from './catalog.js';
import { catalogProblems } from './catalog-check.js';

let env: Awaited<ReturnType<typeof createTestDatabase>>;
beforeAll(async () => { env = await createTestDatabase('rls_catalog'); await env.migrate(); });
afterAll(async () => { await env?.drop(); });

/** Aplica `change` e roda o F1 numa transação desfeita no fim: o banco do arquivo fica como estava. */
async function problemsAfter(change: (tx: TransactionSql) => Promise<unknown>): Promise<string[]> {
  const rollback = new Error('rollback');
  let problems: string[] = [];
  await env.client.begin(async (tx) => {
    await change(tx);
    problems = await catalogProblems(tx);
    throw rollback;
  }).catch((error: unknown) => { if (error !== rollback) throw error; });
  return problems;
}

describe('F1: catálogo de RLS', () => {
  it('as 99 tabelas estão classificadas e o banco confere com o catálogo', async () => {
    expect(RLS_CATALOG).toHaveLength(99);
    expect(new Set(RLS_CATALOG.map((entry) => entry.table)).size).toBe(99);
    expect(await catalogProblems(env.client)).toEqual([]);
  });
  it('contagem de protegidas desta Spec', () => {
    expect(RLS_CATALOG.filter((entry) => entry.state === 'protegida').map((entry) => entry.table).sort()).toEqual([
      'account_members',
      'account_subscriptions',
      'accountant_xml_deliveries',
      'accounts',
      'companies',
      'company_fiscal_certificate_events',
      'company_fiscal_certificates',
      'company_logo_files',
      'company_settings',
      'company_users',
      'crm_activities',
      'crm_contacts',
      'crm_forms',
      'crm_lead_entries',
      'crm_meeting_events',
      'crm_meeting_participants',
      'crm_meeting_reminder_occurrences',
      'crm_meeting_reminder_rules',
      'crm_meetings',
      'crm_opportunities',
      'crm_pipeline_stages',
      'crm_pipelines',
      'crm_proposal_commands',
      'crm_proposal_counters',
      'crm_proposal_events',
      'crm_proposal_items',
      'crm_proposals',
      'crm_settings',
      'customers',
      'finance_manual_commands',
      'finance_manual_entries',
      'finance_manual_installments',
      'finance_manual_movements',
      'nfse_document_events',
      'nfse_documents',
      'nfse_dps',
      'nfse_emission_requests',
      'nfse_events',
      'nfse_previews',
      'nfse_series',
      'nfse_series_adjustments',
      'nfse_tax_profile_revisions',
      'nfse_tax_profiles',
      'nfse_transmission_attempts',
      'receivable_movements',
      'receivables',
      'sale_installments',
      'sale_items',
      'sale_order_codes',
      'sale_reference_history',
      'sale_status_history',
      'sales',
      'service_municipal_tax_codes',
      'services',
      'stored_files',
      'user_invitation_companies',
      'user_invitations',
      'user_management_commands',
      'user_management_events',
      'user_notifications',
    ]);
  });
  it('pendentes iguais ao limite, que só diminui (M4)', () => {
    expect(RLS_CATALOG.filter((entry) => entry.state === 'pendente')).toHaveLength(PENDING_LIMIT);
  });
  it('acusa tabela fora do catálogo, pendente com RLS e papel sem DML', async () => {
    expect(await problemsAfter((tx) => tx.unsafe('create table rls_f1_probe (id int)'))).toEqual(['fora do catálogo: rls_f1_probe']);
    expect(await problemsAfter((tx) => tx.unsafe('alter table email_messages enable row level security'))).toEqual(['pendente com RLS ou policy: email_messages']);
    expect(await problemsAfter((tx) => tx.unsafe('revoke update on email_messages from gestaonf_system'))).toEqual(['sem DML para gestaonf_system: email_messages']);
  });
  it('acusa protegida sem FORCE, _app fora da forma, policy extra e _app restritiva', async () => {
    expect(await problemsAfter((tx) => tx.unsafe('alter table customers no force row level security'))).toEqual(['protegida sem ENABLE/FORCE: customers']);
    expect(await problemsAfter((tx) => tx.unsafe('alter policy customers_app on customers using (company_id = any (public.app_company_ids()))'))).toEqual(['policy _app fora do padrão: customers']);
    expect(await problemsAfter((tx) => tx.unsafe('create policy customers_extra on customers for select to gestaonf_app using (true)'))).toEqual(['policies diferentes de _app e _system: customers']);
    expect(await problemsAfter(async (tx) => {
      await tx.unsafe('drop policy customers_app on customers');
      await tx.unsafe(`create policy customers_app on customers as restrictive for all to gestaonf_app
        using (company_id = any ((select public.app_company_ids())::uuid[])) with check (company_id = any ((select public.app_company_ids())::uuid[]))`);
    })).toEqual(['policy _app fora do padrão: customers']);
  });
  it('acusa policy de vínculos restritiva, extra ou fora da R8 (Spec 01, R28)', async () => {
    expect(await problemsAfter(async (tx) => {
      await tx.unsafe('drop policy companies_app on companies');
      await tx.unsafe(`create policy companies_app on companies as restrictive for all to gestaonf_app
        using (id = any ((select public.app_company_ids_or_empty())::uuid[]) or account_id = any ((select public.app_account_ids())::uuid[]))
        with check (id = any ((select public.app_company_ids_or_empty())::uuid[]) or account_id = any ((select public.app_account_ids())::uuid[]))`);
    })).toEqual(['policy fora da R8: companies_app']);
    expect(await problemsAfter((tx) => tx.unsafe('create policy accounts_extra on accounts for select to gestaonf_app using (true)'))).toEqual(['policies diferentes da R8 (Spec 01): accounts']);
    expect(await problemsAfter((tx) => tx.unsafe('alter policy account_members_app_insert on account_members with check (true)'))).toEqual(['policy fora da R8: account_members_app_insert']);
  });
  it('acusa policy de movimento fora da R6: alterada ou com UPDATE para o app (Spec 03)', async () => {
    expect(await problemsAfter((tx) => tx.unsafe('alter policy receivable_movements_app on receivable_movements using (true)'))).toEqual(['policy fora da R6: receivable_movements_app']);
    expect(await problemsAfter((tx) => tx.unsafe('create policy receivable_movements_app_update on receivable_movements for update to gestaonf_app using (true)')))
      .toEqual(['policies diferentes da R6 (Spec 03): receivable_movements']);
  });
  it('acusa desvios do CRM: owner_definer ausente, log alterado e UPDATE para o app (Spec 04)', async () => {
    expect(await problemsAfter((tx) => tx.unsafe('drop policy crm_forms_owner_definer on crm_forms'))).toEqual(['policies diferentes de _app e _system: crm_forms']);
    expect(await problemsAfter((tx) => tx.unsafe('alter policy crm_activities_app on crm_activities using (true)'))).toEqual(['policy fora da R6: crm_activities_app']);
    expect(await problemsAfter((tx) => tx.unsafe('create policy crm_activities_app_update on crm_activities for update to gestaonf_app using (true)')))
      .toEqual(['policies diferentes da R6 (Spec 03): crm_activities']);
  });
  it('acusa desvios do fiscal: histórico alterado e policy extra (Spec 05)', async () => {
    expect(await problemsAfter((tx) => tx.unsafe('alter policy nfse_events_app on nfse_events using (true)'))).toEqual(['policy fora da R6: nfse_events_app']);
    expect(await problemsAfter((tx) => tx.unsafe('create policy nfse_dps_app_extra on nfse_dps for select to gestaonf_app using (true)')))
      .toEqual(['policies diferentes de _app e _system: nfse_dps']);
  });
});
