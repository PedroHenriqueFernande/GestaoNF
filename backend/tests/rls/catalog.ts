/** Classificação de todas as tabelas de public (Spec mestra seção 6). A lista de pendentes só diminui. */
export type RlsMode = 'company' | 'vinculos';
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
};

/** Tabelas já protegidas e o modo de cada uma. Cada Spec acrescenta as suas aqui, junto com a migration de ativação. */
const PROTECTED: Readonly<Record<string, RlsMode>> = {
  customers: 'company', services: 'company', service_municipal_tax_codes: 'company',
  // Spec 01 (R8, R28): policies por tabela, conferidas em catalog-check.ts (VINCULOS_POLICIES).
  companies: 'vinculos', company_users: 'vinculos', accounts: 'vinculos', account_members: 'vinculos', account_subscriptions: 'vinculos',
};

/** M4: a lista de pendentes só diminui. Cada Spec que protege tabelas baixa este número; subir exige justificativa na Spec. */
export const PENDING_LIMIT = 84;

export const RLS_CATALOG: readonly CatalogEntry[] = Object.entries(PLANNED).flatMap(([spec, tables]) =>
  tables.map((table) => (PROTECTED[table] ? { table, spec, state: 'protegida', mode: PROTECTED[table] } : { table, spec, state: 'pendente' })));
