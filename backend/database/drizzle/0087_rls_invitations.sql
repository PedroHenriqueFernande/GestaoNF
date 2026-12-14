-- Spec RLS 02 (R1 a R5): contratação obrigatória no contexto, policy do dono e policies das 4 tabelas de convites e gestão.
-- Só o INSERT de eventos cita outra tabela (accounts); nenhuma cita users (R5).

CREATE FUNCTION public.app_account_ids_required() RETURNS uuid[]
LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path = pg_catalog AS $$
DECLARE ids uuid[];
BEGIN
  ids := public.app_account_ids();
  IF cardinality(ids) = 0 THEN
    RAISE EXCEPTION 'rls_account_context_missing' USING ERRCODE = '42501';
  END IF;
  RETURN ids;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.app_account_ids_required() FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.app_account_ids_required() TO gestaonf_app;
--> statement-breakpoint
-- R2 (D7 da 01): app_resolve_invitation lê user_invitations como dono; com FORCE, o dono também passa pelo RLS.
DO $$
DECLARE o text;
BEGIN
  SELECT pg_get_userbyid(c.relowner) INTO o FROM pg_class c WHERE c.oid = 'public.user_invitations'::regclass;
  EXECUTE format('CREATE POLICY user_invitations_owner_definer ON public.user_invitations FOR SELECT TO %I USING (true)', o);
END $$;
--> statement-breakpoint
CREATE POLICY user_invitations_app ON public.user_invitations FOR SELECT TO gestaonf_app
  USING (account_id = ANY ((SELECT public.app_account_ids_required())::uuid[]));
--> statement-breakpoint
CREATE POLICY user_invitations_app_insert ON public.user_invitations FOR INSERT TO gestaonf_app
  WITH CHECK (account_id = ANY ((SELECT public.app_account_ids_required())::uuid[]));
--> statement-breakpoint
CREATE POLICY user_invitations_app_update ON public.user_invitations FOR UPDATE TO gestaonf_app
  USING (account_id = ANY ((SELECT public.app_account_ids_required())::uuid[]))
  WITH CHECK (account_id = ANY ((SELECT public.app_account_ids_required())::uuid[]));
--> statement-breakpoint
CREATE POLICY user_invitations_system ON public.user_invitations FOR ALL TO gestaonf_system USING (true) WITH CHECK (true);
--> statement-breakpoint
CREATE POLICY user_invitation_companies_app ON public.user_invitation_companies FOR SELECT TO gestaonf_app
  USING (account_id = ANY ((SELECT public.app_account_ids_required())::uuid[]));
--> statement-breakpoint
CREATE POLICY user_invitation_companies_app_insert ON public.user_invitation_companies FOR INSERT TO gestaonf_app
  WITH CHECK (account_id = ANY ((SELECT public.app_account_ids_required())::uuid[]));
--> statement-breakpoint
CREATE POLICY user_invitation_companies_app_delete ON public.user_invitation_companies FOR DELETE TO gestaonf_app
  USING (account_id = ANY ((SELECT public.app_account_ids_required())::uuid[]));
--> statement-breakpoint
CREATE POLICY user_invitation_companies_system ON public.user_invitation_companies FOR ALL TO gestaonf_system USING (true) WITH CHECK (true);
--> statement-breakpoint
CREATE POLICY user_management_commands_app ON public.user_management_commands FOR SELECT TO gestaonf_app
  USING (account_id = ANY ((SELECT public.app_account_ids_required())::uuid[]));
--> statement-breakpoint
CREATE POLICY user_management_commands_app_insert ON public.user_management_commands FOR INSERT TO gestaonf_app
  WITH CHECK (account_id = ANY ((SELECT public.app_account_ids_required())::uuid[]));
--> statement-breakpoint
CREATE POLICY user_management_commands_system ON public.user_management_commands FOR ALL TO gestaonf_system USING (true) WITH CHECK (true);
--> statement-breakpoint
CREATE POLICY user_management_events_app ON public.user_management_events FOR SELECT TO gestaonf_app
  USING (account_id = ANY ((SELECT public.app_account_ids_required())::uuid[]));
--> statement-breakpoint
-- R3 e R6 (M1): createInTx grava o evento da contratação recém-criada no contexto só de usuário.
CREATE POLICY user_management_events_app_insert ON public.user_management_events FOR INSERT TO gestaonf_app
  WITH CHECK (account_id = ANY ((SELECT public.app_account_ids())::uuid[])
    OR account_id IN (SELECT a.id FROM public.accounts a WHERE a.owner_user_id = (SELECT public.app_user_id())));
--> statement-breakpoint
CREATE POLICY user_management_events_system ON public.user_management_events FOR ALL TO gestaonf_system USING (true) WITH CHECK (true);
--> statement-breakpoint
ALTER TABLE public.user_invitations ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE public.user_invitations FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE public.user_invitation_companies ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE public.user_invitation_companies FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE public.user_management_commands ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE public.user_management_commands FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE public.user_management_events ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE public.user_management_events FORCE ROW LEVEL SECURITY;
