-- Spec RLS 00, R27: piloto. Reversão (Spec 00 seção 4 e 7.3, nível A): NO FORCE e DISABLE ROW LEVEL SECURITY nas três tabelas; as policies podem ficar.
ALTER TABLE "customers" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "customers" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "customers_app" ON "customers" AS PERMISSIVE FOR ALL TO "gestaonf_app"
  USING ("company_id" = ANY ((SELECT public.app_company_ids())::uuid[])) WITH CHECK ("company_id" = ANY ((SELECT public.app_company_ids())::uuid[]));--> statement-breakpoint
CREATE POLICY "customers_system" ON "customers" AS PERMISSIVE FOR ALL TO "gestaonf_system" USING (true) WITH CHECK (true);--> statement-breakpoint
ALTER TABLE "services" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "services" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "services_app" ON "services" AS PERMISSIVE FOR ALL TO "gestaonf_app"
  USING ("company_id" = ANY ((SELECT public.app_company_ids())::uuid[])) WITH CHECK ("company_id" = ANY ((SELECT public.app_company_ids())::uuid[]));--> statement-breakpoint
CREATE POLICY "services_system" ON "services" AS PERMISSIVE FOR ALL TO "gestaonf_system" USING (true) WITH CHECK (true);--> statement-breakpoint
ALTER TABLE "service_municipal_tax_codes" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "service_municipal_tax_codes" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "service_municipal_tax_codes_app" ON "service_municipal_tax_codes" AS PERMISSIVE FOR ALL TO "gestaonf_app"
  USING ("company_id" = ANY ((SELECT public.app_company_ids())::uuid[])) WITH CHECK ("company_id" = ANY ((SELECT public.app_company_ids())::uuid[]));--> statement-breakpoint
CREATE POLICY "service_municipal_tax_codes_system" ON "service_municipal_tax_codes" AS PERMISSIVE FOR ALL TO "gestaonf_system" USING (true) WITH CHECK (true);
