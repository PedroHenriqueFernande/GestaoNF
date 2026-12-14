-- Spec RLS 04, R2 e R8. Reversão (Spec 04, 7.4, nível A): NO FORCE e DISABLE ROW LEVEL SECURITY nas 20 tabelas; as policies podem ficar.
-- Modo movimento (só SELECT e INSERT para o app): crm_activities, crm_meeting_events, crm_proposal_events e crm_proposal_commands.
ALTER TABLE "crm_contacts" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "crm_contacts" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "crm_contacts_app" ON "crm_contacts" AS PERMISSIVE FOR ALL TO "gestaonf_app"
  USING ("company_id" = ANY ((SELECT public.app_company_ids())::uuid[])) WITH CHECK ("company_id" = ANY ((SELECT public.app_company_ids())::uuid[]));
--> statement-breakpoint
CREATE POLICY "crm_contacts_system" ON "crm_contacts" AS PERMISSIVE FOR ALL TO "gestaonf_system" USING (true) WITH CHECK (true);
--> statement-breakpoint
ALTER TABLE "crm_pipelines" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "crm_pipelines" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "crm_pipelines_app" ON "crm_pipelines" AS PERMISSIVE FOR ALL TO "gestaonf_app"
  USING ("company_id" = ANY ((SELECT public.app_company_ids())::uuid[])) WITH CHECK ("company_id" = ANY ((SELECT public.app_company_ids())::uuid[]));
--> statement-breakpoint
CREATE POLICY "crm_pipelines_system" ON "crm_pipelines" AS PERMISSIVE FOR ALL TO "gestaonf_system" USING (true) WITH CHECK (true);
--> statement-breakpoint
ALTER TABLE "crm_pipeline_stages" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "crm_pipeline_stages" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "crm_pipeline_stages_app" ON "crm_pipeline_stages" AS PERMISSIVE FOR ALL TO "gestaonf_app"
  USING ("company_id" = ANY ((SELECT public.app_company_ids())::uuid[])) WITH CHECK ("company_id" = ANY ((SELECT public.app_company_ids())::uuid[]));
--> statement-breakpoint
CREATE POLICY "crm_pipeline_stages_system" ON "crm_pipeline_stages" AS PERMISSIVE FOR ALL TO "gestaonf_system" USING (true) WITH CHECK (true);
--> statement-breakpoint
ALTER TABLE "crm_forms" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "crm_forms" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "crm_forms_app" ON "crm_forms" AS PERMISSIVE FOR ALL TO "gestaonf_app"
  USING ("company_id" = ANY ((SELECT public.app_company_ids())::uuid[])) WITH CHECK ("company_id" = ANY ((SELECT public.app_company_ids())::uuid[]));
--> statement-breakpoint
CREATE POLICY "crm_forms_system" ON "crm_forms" AS PERMISSIVE FOR ALL TO "gestaonf_system" USING (true) WITH CHECK (true);
--> statement-breakpoint
-- R2: com FORCE, os DEFINER app_resolve_public_form e app_form_slugs_taken leem crm_forms como dono (correção M3.7 da Spec 01).
DO $$
DECLARE o text;
BEGIN
  SELECT pg_get_userbyid(c.relowner) INTO o FROM pg_class c WHERE c.oid = 'public.crm_forms'::regclass;
  EXECUTE format('CREATE POLICY %I ON public.crm_forms FOR SELECT TO %I USING (true)', 'crm_forms_owner_definer', o);
END $$;
--> statement-breakpoint
ALTER TABLE "crm_lead_entries" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "crm_lead_entries" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "crm_lead_entries_app" ON "crm_lead_entries" AS PERMISSIVE FOR ALL TO "gestaonf_app"
  USING ("company_id" = ANY ((SELECT public.app_company_ids())::uuid[])) WITH CHECK ("company_id" = ANY ((SELECT public.app_company_ids())::uuid[]));
--> statement-breakpoint
CREATE POLICY "crm_lead_entries_system" ON "crm_lead_entries" AS PERMISSIVE FOR ALL TO "gestaonf_system" USING (true) WITH CHECK (true);
--> statement-breakpoint
ALTER TABLE "crm_opportunities" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "crm_opportunities" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "crm_opportunities_app" ON "crm_opportunities" AS PERMISSIVE FOR ALL TO "gestaonf_app"
  USING ("company_id" = ANY ((SELECT public.app_company_ids())::uuid[])) WITH CHECK ("company_id" = ANY ((SELECT public.app_company_ids())::uuid[]));
--> statement-breakpoint
CREATE POLICY "crm_opportunities_system" ON "crm_opportunities" AS PERMISSIVE FOR ALL TO "gestaonf_system" USING (true) WITH CHECK (true);
--> statement-breakpoint
ALTER TABLE "crm_settings" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "crm_settings" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "crm_settings_app" ON "crm_settings" AS PERMISSIVE FOR ALL TO "gestaonf_app"
  USING ("company_id" = ANY ((SELECT public.app_company_ids())::uuid[])) WITH CHECK ("company_id" = ANY ((SELECT public.app_company_ids())::uuid[]));
--> statement-breakpoint
CREATE POLICY "crm_settings_system" ON "crm_settings" AS PERMISSIVE FOR ALL TO "gestaonf_system" USING (true) WITH CHECK (true);
--> statement-breakpoint
ALTER TABLE "crm_meetings" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "crm_meetings" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "crm_meetings_app" ON "crm_meetings" AS PERMISSIVE FOR ALL TO "gestaonf_app"
  USING ("company_id" = ANY ((SELECT public.app_company_ids())::uuid[])) WITH CHECK ("company_id" = ANY ((SELECT public.app_company_ids())::uuid[]));
--> statement-breakpoint
CREATE POLICY "crm_meetings_system" ON "crm_meetings" AS PERMISSIVE FOR ALL TO "gestaonf_system" USING (true) WITH CHECK (true);
--> statement-breakpoint
ALTER TABLE "crm_meeting_participants" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "crm_meeting_participants" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "crm_meeting_participants_app" ON "crm_meeting_participants" AS PERMISSIVE FOR ALL TO "gestaonf_app"
  USING ("company_id" = ANY ((SELECT public.app_company_ids())::uuid[])) WITH CHECK ("company_id" = ANY ((SELECT public.app_company_ids())::uuid[]));
--> statement-breakpoint
CREATE POLICY "crm_meeting_participants_system" ON "crm_meeting_participants" AS PERMISSIVE FOR ALL TO "gestaonf_system" USING (true) WITH CHECK (true);
--> statement-breakpoint
ALTER TABLE "crm_meeting_reminder_rules" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "crm_meeting_reminder_rules" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "crm_meeting_reminder_rules_app" ON "crm_meeting_reminder_rules" AS PERMISSIVE FOR ALL TO "gestaonf_app"
  USING ("company_id" = ANY ((SELECT public.app_company_ids())::uuid[])) WITH CHECK ("company_id" = ANY ((SELECT public.app_company_ids())::uuid[]));
--> statement-breakpoint
CREATE POLICY "crm_meeting_reminder_rules_system" ON "crm_meeting_reminder_rules" AS PERMISSIVE FOR ALL TO "gestaonf_system" USING (true) WITH CHECK (true);
--> statement-breakpoint
ALTER TABLE "crm_meeting_reminder_occurrences" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "crm_meeting_reminder_occurrences" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "crm_meeting_reminder_occurrences_app" ON "crm_meeting_reminder_occurrences" AS PERMISSIVE FOR ALL TO "gestaonf_app"
  USING ("company_id" = ANY ((SELECT public.app_company_ids())::uuid[])) WITH CHECK ("company_id" = ANY ((SELECT public.app_company_ids())::uuid[]));
--> statement-breakpoint
CREATE POLICY "crm_meeting_reminder_occurrences_system" ON "crm_meeting_reminder_occurrences" AS PERMISSIVE FOR ALL TO "gestaonf_system" USING (true) WITH CHECK (true);
--> statement-breakpoint
ALTER TABLE "user_notifications" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "user_notifications" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "user_notifications_app" ON "user_notifications" AS PERMISSIVE FOR ALL TO "gestaonf_app"
  USING ("company_id" = ANY ((SELECT public.app_company_ids())::uuid[])) WITH CHECK ("company_id" = ANY ((SELECT public.app_company_ids())::uuid[]));
--> statement-breakpoint
CREATE POLICY "user_notifications_system" ON "user_notifications" AS PERMISSIVE FOR ALL TO "gestaonf_system" USING (true) WITH CHECK (true);
--> statement-breakpoint
ALTER TABLE "crm_proposal_counters" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "crm_proposal_counters" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "crm_proposal_counters_app" ON "crm_proposal_counters" AS PERMISSIVE FOR ALL TO "gestaonf_app"
  USING ("company_id" = ANY ((SELECT public.app_company_ids())::uuid[])) WITH CHECK ("company_id" = ANY ((SELECT public.app_company_ids())::uuid[]));
--> statement-breakpoint
CREATE POLICY "crm_proposal_counters_system" ON "crm_proposal_counters" AS PERMISSIVE FOR ALL TO "gestaonf_system" USING (true) WITH CHECK (true);
--> statement-breakpoint
ALTER TABLE "crm_proposals" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "crm_proposals" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "crm_proposals_app" ON "crm_proposals" AS PERMISSIVE FOR ALL TO "gestaonf_app"
  USING ("company_id" = ANY ((SELECT public.app_company_ids())::uuid[])) WITH CHECK ("company_id" = ANY ((SELECT public.app_company_ids())::uuid[]));
--> statement-breakpoint
CREATE POLICY "crm_proposals_system" ON "crm_proposals" AS PERMISSIVE FOR ALL TO "gestaonf_system" USING (true) WITH CHECK (true);
--> statement-breakpoint
ALTER TABLE "crm_proposal_items" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "crm_proposal_items" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "crm_proposal_items_app" ON "crm_proposal_items" AS PERMISSIVE FOR ALL TO "gestaonf_app"
  USING ("company_id" = ANY ((SELECT public.app_company_ids())::uuid[])) WITH CHECK ("company_id" = ANY ((SELECT public.app_company_ids())::uuid[]));
--> statement-breakpoint
CREATE POLICY "crm_proposal_items_system" ON "crm_proposal_items" AS PERMISSIVE FOR ALL TO "gestaonf_system" USING (true) WITH CHECK (true);
--> statement-breakpoint
ALTER TABLE "company_logo_files" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "company_logo_files" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "company_logo_files_app" ON "company_logo_files" AS PERMISSIVE FOR ALL TO "gestaonf_app"
  USING ("company_id" = ANY ((SELECT public.app_company_ids())::uuid[])) WITH CHECK ("company_id" = ANY ((SELECT public.app_company_ids())::uuid[]));
--> statement-breakpoint
CREATE POLICY "company_logo_files_system" ON "company_logo_files" AS PERMISSIVE FOR ALL TO "gestaonf_system" USING (true) WITH CHECK (true);
--> statement-breakpoint
ALTER TABLE "crm_activities" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "crm_activities" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "crm_activities_app" ON "crm_activities" AS PERMISSIVE FOR SELECT TO "gestaonf_app"
  USING ("company_id" = ANY ((SELECT public.app_company_ids())::uuid[]));
--> statement-breakpoint
CREATE POLICY "crm_activities_app_insert" ON "crm_activities" AS PERMISSIVE FOR INSERT TO "gestaonf_app"
  WITH CHECK ("company_id" = ANY ((SELECT public.app_company_ids())::uuid[]));
--> statement-breakpoint
CREATE POLICY "crm_activities_system" ON "crm_activities" AS PERMISSIVE FOR ALL TO "gestaonf_system" USING (true) WITH CHECK (true);
--> statement-breakpoint
ALTER TABLE "crm_meeting_events" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "crm_meeting_events" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "crm_meeting_events_app" ON "crm_meeting_events" AS PERMISSIVE FOR SELECT TO "gestaonf_app"
  USING ("company_id" = ANY ((SELECT public.app_company_ids())::uuid[]));
--> statement-breakpoint
CREATE POLICY "crm_meeting_events_app_insert" ON "crm_meeting_events" AS PERMISSIVE FOR INSERT TO "gestaonf_app"
  WITH CHECK ("company_id" = ANY ((SELECT public.app_company_ids())::uuid[]));
--> statement-breakpoint
CREATE POLICY "crm_meeting_events_system" ON "crm_meeting_events" AS PERMISSIVE FOR ALL TO "gestaonf_system" USING (true) WITH CHECK (true);
--> statement-breakpoint
ALTER TABLE "crm_proposal_events" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "crm_proposal_events" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "crm_proposal_events_app" ON "crm_proposal_events" AS PERMISSIVE FOR SELECT TO "gestaonf_app"
  USING ("company_id" = ANY ((SELECT public.app_company_ids())::uuid[]));
--> statement-breakpoint
CREATE POLICY "crm_proposal_events_app_insert" ON "crm_proposal_events" AS PERMISSIVE FOR INSERT TO "gestaonf_app"
  WITH CHECK ("company_id" = ANY ((SELECT public.app_company_ids())::uuid[]));
--> statement-breakpoint
CREATE POLICY "crm_proposal_events_system" ON "crm_proposal_events" AS PERMISSIVE FOR ALL TO "gestaonf_system" USING (true) WITH CHECK (true);
--> statement-breakpoint
ALTER TABLE "crm_proposal_commands" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "crm_proposal_commands" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "crm_proposal_commands_app" ON "crm_proposal_commands" AS PERMISSIVE FOR SELECT TO "gestaonf_app"
  USING ("company_id" = ANY ((SELECT public.app_company_ids())::uuid[]));
--> statement-breakpoint
CREATE POLICY "crm_proposal_commands_app_insert" ON "crm_proposal_commands" AS PERMISSIVE FOR INSERT TO "gestaonf_app"
  WITH CHECK ("company_id" = ANY ((SELECT public.app_company_ids())::uuid[]));
--> statement-breakpoint
CREATE POLICY "crm_proposal_commands_system" ON "crm_proposal_commands" AS PERMISSIVE FOR ALL TO "gestaonf_system" USING (true) WITH CHECK (true);
