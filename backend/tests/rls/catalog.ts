/** Classificação de todas as tabelas de public (Spec mestra seção 6). A lista de pendentes só diminui. */
export type RlsMode = 'company' | 'vinculos' | 'contratacao' | 'movimento';
export type CatalogEntry = { table: string; spec: string; state: 'protegida' | 'pendente'; mode?: RlsMode };

const PLANNED: Record<string, readonly string[]> = {
  '00': ['customers', 'services', 'service_municipal_tax_codes'],
  '01': ['companies', 'company_users', 'accounts', 'account_members', 'account_subscriptions'],
  '02': ['user_invitations', 'user_invitation_companies', 'user_management_commands', 'user_management_events'],
  '03': ['stored_files', 'sale_order_codes', 'sales', 'sale_items', 'sale_installments', 'receivables', 'receivable_movements',
    'finance_manual_entries', 'finance_manual_installments', 'finance_manual_movements', 'finance_manual_commands',
    'sale_status_history', 'sale_reference_history', 'company_settings'],
  '04': ['crm_contacts', 'crm_pipelines', 'crm_pipeline_stages', 'crm_forms', 'crm_lead_entries', 'crm_opportunities', 'crm_settings',
    'crm_meetings', 'crm_meeting_participants', 'crm_meeting_reminder_rules', 'crm_meeting_reminder_occurrences', 'crm_meeting_events',
    'crm_proposal_counters', 'crm_proposals', 'crm_proposal_items', 'crm_proposal_events', 'crm_proposal_commands', 'crm_activities',
    'user_notifications', 'company_logo_files'],
  '05': ['company_fiscal_certificates', 'company_fiscal_certificate_events', 'nfse_series', 'nfse_series_adjustments', 'nfse_tax_profiles',
    'nfse_tax_profile_revisions', 'nfse_dps', 'nfse_previews', 'nfse_emission_requests', 'nfse_documents', 'nfse_document_events',
    'nfse_transmission_attempts', 'nfse_events', 'accountant_xml_deliveries'],
  '06': ['email_messages', 'email_attachments', 'support_conversations', 'support_messages', 'support_actions'],
  '07a': ['whatsapp_connections', 'whatsapp_links', 'whatsapp_identity_aliases', 'whatsapp_link_challenges', 'whatsapp_link_companies',
    'whatsapp_sessions', 'whatsapp_consent_events'],
  '07b': ['whatsapp_inbox_events', 'whatsapp_status_events', 'whatsapp_requests', 'whatsapp_outbound_messages', 'whatsapp_send_attempts',
    'whatsapp_waha_pdf_staging'],
  '08': ['nero_conversations', 'nero_messages', 'assistant_runs', 'assistant_actions', 'nero_nfse_followups'],
  '09a': ['users', 'user_credentials', 'auth_sessions', 'password_reset_tokens', 'signup_requests', 'user_avatar_files'],
  '09b': ['public_request_limits', 'email_events', 'integration_outbox'],
  // Spec Planos e Cobrança 11.6: sem RLS nesta entrega; acesso só pelo módulo billing. Entram no plano de RLS em andamento.
  '10': ['company_plans', 'billing_charges', 'billing_pix_authorizations', 'billing_webhook_events', 'billing_effects', 'billing_plan_events',
    'billing_checkout_requests'],
};

/** Tabelas já protegidas e o modo de cada uma. Cada Spec acrescenta as suas aqui, junto com a migration de ativação. */
const PROTECTED: Readonly<Record<string, RlsMode>> = {
  customers: 'company', services: 'company', service_municipal_tax_codes: 'company',
  // Spec 01 (R8, R28): policies por tabela, conferidas em catalog-check.ts (VINCULOS_POLICIES).
  companies: 'vinculos', company_users: 'vinculos', accounts: 'vinculos', account_members: 'vinculos', account_subscriptions: 'vinculos',
  // Spec 02 (R3, R15): policies por tabela, conferidas em catalog-check.ts (CONTRATACAO_POLICIES).
  user_invitations: 'contratacao', user_invitation_companies: 'contratacao', user_management_commands: 'contratacao', user_management_events: 'contratacao',
  // Spec 03 (R5, R6): onze por empresa e três de movimento (só SELECT e INSERT para o app), conferidas em catalog-check.ts (MOVIMENTO_POLICIES).
  stored_files: 'company', sale_order_codes: 'company', sales: 'company', sale_items: 'company', sale_installments: 'company', receivables: 'company',
  finance_manual_entries: 'company', finance_manual_installments: 'company', sale_status_history: 'company', sale_reference_history: 'company', company_settings: 'company',
  receivable_movements: 'movimento', finance_manual_movements: 'movimento', finance_manual_commands: 'movimento',
  // Spec 04 (R8): dezesseis por empresa e quatro de log (só SELECT e INSERT para o app), conferidas em catalog-check.ts (MOVIMENTO_POLICIES).
  crm_contacts: 'company', crm_pipelines: 'company', crm_pipeline_stages: 'company', crm_forms: 'company', crm_lead_entries: 'company', crm_opportunities: 'company',
  crm_settings: 'company', crm_meetings: 'company', crm_meeting_participants: 'company', crm_meeting_reminder_rules: 'company',
  crm_meeting_reminder_occurrences: 'company', user_notifications: 'company', crm_proposal_counters: 'company', crm_proposals: 'company',
  crm_proposal_items: 'company', company_logo_files: 'company',
  crm_activities: 'movimento', crm_meeting_events: 'movimento', crm_proposal_events: 'movimento', crm_proposal_commands: 'movimento',
  // Spec 05 (R6): dez por empresa e quatro de histórico (só SELECT e INSERT para o app), conferidas em catalog-check.ts (MOVIMENTO_POLICIES).
  company_fiscal_certificates: 'company', nfse_series: 'company', nfse_tax_profiles: 'company', nfse_dps: 'company', nfse_previews: 'company',
  nfse_emission_requests: 'company', nfse_documents: 'company', nfse_document_events: 'company', nfse_transmission_attempts: 'company', accountant_xml_deliveries: 'company',
  nfse_events: 'movimento', company_fiscal_certificate_events: 'movimento', nfse_series_adjustments: 'movimento', nfse_tax_profile_revisions: 'movimento',
};

/** M4: a lista de pendentes só diminui. Cada Spec que protege tabelas baixa este número; subir exige justificativa na Spec.
 *  39 = 53 (Spec 04) menos as 14 da Spec 05. As de billing seguem pendentes (Spec 10). */
export const PENDING_LIMIT = 39;

export const RLS_CATALOG: readonly CatalogEntry[] = Object.entries(PLANNED).flatMap(([spec, tables]) =>
  tables.map((table) => (PROTECTED[table] ? { table, spec, state: 'protegida', mode: PROTECTED[table] } : { table, spec, state: 'pendente' })));
