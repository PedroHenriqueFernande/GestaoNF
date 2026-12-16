-- Spec RLS 05, R6 e R7. Reversão (Spec 05, 7.4, nível A): NO FORCE e DISABLE ROW LEVEL SECURITY nas 14 tabelas; as policies podem ficar.
-- Modo movimento (só SELECT e INSERT para o app): nfse_events, company_fiscal_certificate_events, nfse_series_adjustments e nfse_tax_profile_revisions.
ALTER TABLE "company_fiscal_certificates" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "company_fiscal_certificates" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "company_fiscal_certificates_app" ON "company_fiscal_certificates" AS PERMISSIVE FOR ALL TO "gestaonf_app"
  USING ("company_id" = ANY ((SELECT public.app_company_ids())::uuid[])) WITH CHECK ("company_id" = ANY ((SELECT public.app_company_ids())::uuid[]));
--> statement-breakpoint
CREATE POLICY "company_fiscal_certificates_system" ON "company_fiscal_certificates" AS PERMISSIVE FOR ALL TO "gestaonf_system" USING (true) WITH CHECK (true);
--> statement-breakpoint
ALTER TABLE "nfse_series" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "nfse_series" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "nfse_series_app" ON "nfse_series" AS PERMISSIVE FOR ALL TO "gestaonf_app"
  USING ("company_id" = ANY ((SELECT public.app_company_ids())::uuid[])) WITH CHECK ("company_id" = ANY ((SELECT public.app_company_ids())::uuid[]));
--> statement-breakpoint
CREATE POLICY "nfse_series_system" ON "nfse_series" AS PERMISSIVE FOR ALL TO "gestaonf_system" USING (true) WITH CHECK (true);
--> statement-breakpoint
ALTER TABLE "nfse_tax_profiles" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "nfse_tax_profiles" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "nfse_tax_profiles_app" ON "nfse_tax_profiles" AS PERMISSIVE FOR ALL TO "gestaonf_app"
  USING ("company_id" = ANY ((SELECT public.app_company_ids())::uuid[])) WITH CHECK ("company_id" = ANY ((SELECT public.app_company_ids())::uuid[]));
--> statement-breakpoint
CREATE POLICY "nfse_tax_profiles_system" ON "nfse_tax_profiles" AS PERMISSIVE FOR ALL TO "gestaonf_system" USING (true) WITH CHECK (true);
--> statement-breakpoint
ALTER TABLE "nfse_dps" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "nfse_dps" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "nfse_dps_app" ON "nfse_dps" AS PERMISSIVE FOR ALL TO "gestaonf_app"
  USING ("company_id" = ANY ((SELECT public.app_company_ids())::uuid[])) WITH CHECK ("company_id" = ANY ((SELECT public.app_company_ids())::uuid[]));
--> statement-breakpoint
CREATE POLICY "nfse_dps_system" ON "nfse_dps" AS PERMISSIVE FOR ALL TO "gestaonf_system" USING (true) WITH CHECK (true);
--> statement-breakpoint
ALTER TABLE "nfse_previews" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "nfse_previews" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "nfse_previews_app" ON "nfse_previews" AS PERMISSIVE FOR ALL TO "gestaonf_app"
  USING ("company_id" = ANY ((SELECT public.app_company_ids())::uuid[])) WITH CHECK ("company_id" = ANY ((SELECT public.app_company_ids())::uuid[]));
--> statement-breakpoint
CREATE POLICY "nfse_previews_system" ON "nfse_previews" AS PERMISSIVE FOR ALL TO "gestaonf_system" USING (true) WITH CHECK (true);
--> statement-breakpoint
ALTER TABLE "nfse_emission_requests" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "nfse_emission_requests" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "nfse_emission_requests_app" ON "nfse_emission_requests" AS PERMISSIVE FOR ALL TO "gestaonf_app"
  USING ("company_id" = ANY ((SELECT public.app_company_ids())::uuid[])) WITH CHECK ("company_id" = ANY ((SELECT public.app_company_ids())::uuid[]));
--> statement-breakpoint
CREATE POLICY "nfse_emission_requests_system" ON "nfse_emission_requests" AS PERMISSIVE FOR ALL TO "gestaonf_system" USING (true) WITH CHECK (true);
--> statement-breakpoint
ALTER TABLE "nfse_documents" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "nfse_documents" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "nfse_documents_app" ON "nfse_documents" AS PERMISSIVE FOR ALL TO "gestaonf_app"
  USING ("company_id" = ANY ((SELECT public.app_company_ids())::uuid[])) WITH CHECK ("company_id" = ANY ((SELECT public.app_company_ids())::uuid[]));
--> statement-breakpoint
CREATE POLICY "nfse_documents_system" ON "nfse_documents" AS PERMISSIVE FOR ALL TO "gestaonf_system" USING (true) WITH CHECK (true);
--> statement-breakpoint
ALTER TABLE "nfse_document_events" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "nfse_document_events" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "nfse_document_events_app" ON "nfse_document_events" AS PERMISSIVE FOR ALL TO "gestaonf_app"
  USING ("company_id" = ANY ((SELECT public.app_company_ids())::uuid[])) WITH CHECK ("company_id" = ANY ((SELECT public.app_company_ids())::uuid[]));
--> statement-breakpoint
CREATE POLICY "nfse_document_events_system" ON "nfse_document_events" AS PERMISSIVE FOR ALL TO "gestaonf_system" USING (true) WITH CHECK (true);
--> statement-breakpoint
ALTER TABLE "nfse_transmission_attempts" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "nfse_transmission_attempts" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "nfse_transmission_attempts_app" ON "nfse_transmission_attempts" AS PERMISSIVE FOR ALL TO "gestaonf_app"
  USING ("company_id" = ANY ((SELECT public.app_company_ids())::uuid[])) WITH CHECK ("company_id" = ANY ((SELECT public.app_company_ids())::uuid[]));
--> statement-breakpoint
CREATE POLICY "nfse_transmission_attempts_system" ON "nfse_transmission_attempts" AS PERMISSIVE FOR ALL TO "gestaonf_system" USING (true) WITH CHECK (true);
--> statement-breakpoint
ALTER TABLE "accountant_xml_deliveries" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "accountant_xml_deliveries" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "accountant_xml_deliveries_app" ON "accountant_xml_deliveries" AS PERMISSIVE FOR ALL TO "gestaonf_app"
  USING ("company_id" = ANY ((SELECT public.app_company_ids())::uuid[])) WITH CHECK ("company_id" = ANY ((SELECT public.app_company_ids())::uuid[]));
--> statement-breakpoint
CREATE POLICY "accountant_xml_deliveries_system" ON "accountant_xml_deliveries" AS PERMISSIVE FOR ALL TO "gestaonf_system" USING (true) WITH CHECK (true);
--> statement-breakpoint
ALTER TABLE "nfse_events" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "nfse_events" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "nfse_events_app" ON "nfse_events" AS PERMISSIVE FOR SELECT TO "gestaonf_app"
  USING ("company_id" = ANY ((SELECT public.app_company_ids())::uuid[]));
--> statement-breakpoint
CREATE POLICY "nfse_events_app_insert" ON "nfse_events" AS PERMISSIVE FOR INSERT TO "gestaonf_app"
  WITH CHECK ("company_id" = ANY ((SELECT public.app_company_ids())::uuid[]));
--> statement-breakpoint
CREATE POLICY "nfse_events_system" ON "nfse_events" AS PERMISSIVE FOR ALL TO "gestaonf_system" USING (true) WITH CHECK (true);
--> statement-breakpoint
ALTER TABLE "company_fiscal_certificate_events" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "company_fiscal_certificate_events" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "company_fiscal_certificate_events_app" ON "company_fiscal_certificate_events" AS PERMISSIVE FOR SELECT TO "gestaonf_app"
  USING ("company_id" = ANY ((SELECT public.app_company_ids())::uuid[]));
--> statement-breakpoint
CREATE POLICY "company_fiscal_certificate_events_app_insert" ON "company_fiscal_certificate_events" AS PERMISSIVE FOR INSERT TO "gestaonf_app"
  WITH CHECK ("company_id" = ANY ((SELECT public.app_company_ids())::uuid[]));
--> statement-breakpoint
CREATE POLICY "company_fiscal_certificate_events_system" ON "company_fiscal_certificate_events" AS PERMISSIVE FOR ALL TO "gestaonf_system" USING (true) WITH CHECK (true);
--> statement-breakpoint
ALTER TABLE "nfse_series_adjustments" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "nfse_series_adjustments" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "nfse_series_adjustments_app" ON "nfse_series_adjustments" AS PERMISSIVE FOR SELECT TO "gestaonf_app"
  USING ("company_id" = ANY ((SELECT public.app_company_ids())::uuid[]));
--> statement-breakpoint
CREATE POLICY "nfse_series_adjustments_app_insert" ON "nfse_series_adjustments" AS PERMISSIVE FOR INSERT TO "gestaonf_app"
  WITH CHECK ("company_id" = ANY ((SELECT public.app_company_ids())::uuid[]));
--> statement-breakpoint
CREATE POLICY "nfse_series_adjustments_system" ON "nfse_series_adjustments" AS PERMISSIVE FOR ALL TO "gestaonf_system" USING (true) WITH CHECK (true);
--> statement-breakpoint
ALTER TABLE "nfse_tax_profile_revisions" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "nfse_tax_profile_revisions" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "nfse_tax_profile_revisions_app" ON "nfse_tax_profile_revisions" AS PERMISSIVE FOR SELECT TO "gestaonf_app"
  USING ("company_id" = ANY ((SELECT public.app_company_ids())::uuid[]));
--> statement-breakpoint
CREATE POLICY "nfse_tax_profile_revisions_app_insert" ON "nfse_tax_profile_revisions" AS PERMISSIVE FOR INSERT TO "gestaonf_app"
  WITH CHECK ("company_id" = ANY ((SELECT public.app_company_ids())::uuid[]));
--> statement-breakpoint
CREATE POLICY "nfse_tax_profile_revisions_system" ON "nfse_tax_profile_revisions" AS PERMISSIVE FOR ALL TO "gestaonf_system" USING (true) WITH CHECK (true);
