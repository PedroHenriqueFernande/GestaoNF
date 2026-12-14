-- Spec RLS 03, R5 a R7. Reversão (Spec 03, 7.4, nível A): NO FORCE e DISABLE ROW LEVEL SECURITY nas 14 tabelas; as policies podem ficar.
-- R6: receivable_movements, finance_manual_movements e finance_manual_commands só com SELECT e INSERT para o app (imutáveis).
ALTER TABLE "stored_files" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "stored_files" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "stored_files_app" ON "stored_files" AS PERMISSIVE FOR ALL TO "gestaonf_app"
  USING ("company_id" = ANY ((SELECT public.app_company_ids())::uuid[])) WITH CHECK ("company_id" = ANY ((SELECT public.app_company_ids())::uuid[]));
--> statement-breakpoint
CREATE POLICY "stored_files_system" ON "stored_files" AS PERMISSIVE FOR ALL TO "gestaonf_system" USING (true) WITH CHECK (true);
--> statement-breakpoint
ALTER TABLE "sale_order_codes" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "sale_order_codes" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "sale_order_codes_app" ON "sale_order_codes" AS PERMISSIVE FOR ALL TO "gestaonf_app"
  USING ("company_id" = ANY ((SELECT public.app_company_ids())::uuid[])) WITH CHECK ("company_id" = ANY ((SELECT public.app_company_ids())::uuid[]));
--> statement-breakpoint
CREATE POLICY "sale_order_codes_system" ON "sale_order_codes" AS PERMISSIVE FOR ALL TO "gestaonf_system" USING (true) WITH CHECK (true);
--> statement-breakpoint
ALTER TABLE "sales" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "sales" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "sales_app" ON "sales" AS PERMISSIVE FOR ALL TO "gestaonf_app"
  USING ("company_id" = ANY ((SELECT public.app_company_ids())::uuid[])) WITH CHECK ("company_id" = ANY ((SELECT public.app_company_ids())::uuid[]));
--> statement-breakpoint
CREATE POLICY "sales_system" ON "sales" AS PERMISSIVE FOR ALL TO "gestaonf_system" USING (true) WITH CHECK (true);
--> statement-breakpoint
ALTER TABLE "sale_items" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "sale_items" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "sale_items_app" ON "sale_items" AS PERMISSIVE FOR ALL TO "gestaonf_app"
  USING ("company_id" = ANY ((SELECT public.app_company_ids())::uuid[])) WITH CHECK ("company_id" = ANY ((SELECT public.app_company_ids())::uuid[]));
--> statement-breakpoint
CREATE POLICY "sale_items_system" ON "sale_items" AS PERMISSIVE FOR ALL TO "gestaonf_system" USING (true) WITH CHECK (true);
--> statement-breakpoint
ALTER TABLE "sale_installments" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "sale_installments" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "sale_installments_app" ON "sale_installments" AS PERMISSIVE FOR ALL TO "gestaonf_app"
  USING ("company_id" = ANY ((SELECT public.app_company_ids())::uuid[])) WITH CHECK ("company_id" = ANY ((SELECT public.app_company_ids())::uuid[]));
--> statement-breakpoint
CREATE POLICY "sale_installments_system" ON "sale_installments" AS PERMISSIVE FOR ALL TO "gestaonf_system" USING (true) WITH CHECK (true);
--> statement-breakpoint
ALTER TABLE "receivables" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "receivables" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "receivables_app" ON "receivables" AS PERMISSIVE FOR ALL TO "gestaonf_app"
  USING ("company_id" = ANY ((SELECT public.app_company_ids())::uuid[])) WITH CHECK ("company_id" = ANY ((SELECT public.app_company_ids())::uuid[]));
--> statement-breakpoint
CREATE POLICY "receivables_system" ON "receivables" AS PERMISSIVE FOR ALL TO "gestaonf_system" USING (true) WITH CHECK (true);
--> statement-breakpoint
ALTER TABLE "finance_manual_entries" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "finance_manual_entries" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "finance_manual_entries_app" ON "finance_manual_entries" AS PERMISSIVE FOR ALL TO "gestaonf_app"
  USING ("company_id" = ANY ((SELECT public.app_company_ids())::uuid[])) WITH CHECK ("company_id" = ANY ((SELECT public.app_company_ids())::uuid[]));
--> statement-breakpoint
CREATE POLICY "finance_manual_entries_system" ON "finance_manual_entries" AS PERMISSIVE FOR ALL TO "gestaonf_system" USING (true) WITH CHECK (true);
--> statement-breakpoint
ALTER TABLE "finance_manual_installments" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "finance_manual_installments" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "finance_manual_installments_app" ON "finance_manual_installments" AS PERMISSIVE FOR ALL TO "gestaonf_app"
  USING ("company_id" = ANY ((SELECT public.app_company_ids())::uuid[])) WITH CHECK ("company_id" = ANY ((SELECT public.app_company_ids())::uuid[]));
--> statement-breakpoint
CREATE POLICY "finance_manual_installments_system" ON "finance_manual_installments" AS PERMISSIVE FOR ALL TO "gestaonf_system" USING (true) WITH CHECK (true);
--> statement-breakpoint
ALTER TABLE "sale_status_history" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "sale_status_history" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "sale_status_history_app" ON "sale_status_history" AS PERMISSIVE FOR ALL TO "gestaonf_app"
  USING ("company_id" = ANY ((SELECT public.app_company_ids())::uuid[])) WITH CHECK ("company_id" = ANY ((SELECT public.app_company_ids())::uuid[]));
--> statement-breakpoint
CREATE POLICY "sale_status_history_system" ON "sale_status_history" AS PERMISSIVE FOR ALL TO "gestaonf_system" USING (true) WITH CHECK (true);
--> statement-breakpoint
ALTER TABLE "sale_reference_history" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "sale_reference_history" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "sale_reference_history_app" ON "sale_reference_history" AS PERMISSIVE FOR ALL TO "gestaonf_app"
  USING ("company_id" = ANY ((SELECT public.app_company_ids())::uuid[])) WITH CHECK ("company_id" = ANY ((SELECT public.app_company_ids())::uuid[]));
--> statement-breakpoint
CREATE POLICY "sale_reference_history_system" ON "sale_reference_history" AS PERMISSIVE FOR ALL TO "gestaonf_system" USING (true) WITH CHECK (true);
--> statement-breakpoint
ALTER TABLE "company_settings" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "company_settings" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "company_settings_app" ON "company_settings" AS PERMISSIVE FOR ALL TO "gestaonf_app"
  USING ("company_id" = ANY ((SELECT public.app_company_ids())::uuid[])) WITH CHECK ("company_id" = ANY ((SELECT public.app_company_ids())::uuid[]));
--> statement-breakpoint
CREATE POLICY "company_settings_system" ON "company_settings" AS PERMISSIVE FOR ALL TO "gestaonf_system" USING (true) WITH CHECK (true);
--> statement-breakpoint
ALTER TABLE "receivable_movements" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "receivable_movements" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "receivable_movements_app" ON "receivable_movements" AS PERMISSIVE FOR SELECT TO "gestaonf_app"
  USING ("company_id" = ANY ((SELECT public.app_company_ids())::uuid[]));
--> statement-breakpoint
CREATE POLICY "receivable_movements_app_insert" ON "receivable_movements" AS PERMISSIVE FOR INSERT TO "gestaonf_app"
  WITH CHECK ("company_id" = ANY ((SELECT public.app_company_ids())::uuid[]));
--> statement-breakpoint
CREATE POLICY "receivable_movements_system" ON "receivable_movements" AS PERMISSIVE FOR ALL TO "gestaonf_system" USING (true) WITH CHECK (true);
--> statement-breakpoint
ALTER TABLE "finance_manual_movements" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "finance_manual_movements" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "finance_manual_movements_app" ON "finance_manual_movements" AS PERMISSIVE FOR SELECT TO "gestaonf_app"
  USING ("company_id" = ANY ((SELECT public.app_company_ids())::uuid[]));
--> statement-breakpoint
CREATE POLICY "finance_manual_movements_app_insert" ON "finance_manual_movements" AS PERMISSIVE FOR INSERT TO "gestaonf_app"
  WITH CHECK ("company_id" = ANY ((SELECT public.app_company_ids())::uuid[]));
--> statement-breakpoint
CREATE POLICY "finance_manual_movements_system" ON "finance_manual_movements" AS PERMISSIVE FOR ALL TO "gestaonf_system" USING (true) WITH CHECK (true);
--> statement-breakpoint
ALTER TABLE "finance_manual_commands" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "finance_manual_commands" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "finance_manual_commands_app" ON "finance_manual_commands" AS PERMISSIVE FOR SELECT TO "gestaonf_app"
  USING ("company_id" = ANY ((SELECT public.app_company_ids())::uuid[]));
--> statement-breakpoint
CREATE POLICY "finance_manual_commands_app_insert" ON "finance_manual_commands" AS PERMISSIVE FOR INSERT TO "gestaonf_app"
  WITH CHECK ("company_id" = ANY ((SELECT public.app_company_ids())::uuid[]));
--> statement-breakpoint
CREATE POLICY "finance_manual_commands_system" ON "finance_manual_commands" AS PERMISSIVE FOR ALL TO "gestaonf_system" USING (true) WITH CHECK (true);
