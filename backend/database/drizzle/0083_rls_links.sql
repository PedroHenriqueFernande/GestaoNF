-- Spec RLS 01 (R5 a R8): funções de contexto, funções DEFINER, policy do dono e policies das 5 tabelas de vínculo.
-- Ordem sem ciclo (R8): companies é a base e não cita tabela; as outras citam só companies ou accounts; nenhuma cita users.

CREATE FUNCTION public.app_company_ids_or_empty() RETURNS uuid[]
LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path = pg_catalog AS $$
BEGIN
  PERFORM public.app_context_kind();
  RETURN COALESCE(NULLIF(current_setting('app.company_ids', true), ''), '{}')::uuid[];
END $$;
--> statement-breakpoint
CREATE FUNCTION public.app_account_ids() RETURNS uuid[]
LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path = pg_catalog AS $$
BEGIN
  PERFORM public.app_context_kind();
  RETURN COALESCE(NULLIF(current_setting('app.account_ids', true), ''), '{}')::uuid[];
END $$;
--> statement-breakpoint
-- Bootstrap do resolvedor (R7, R9): vínculos do usuário do contexto, inclusive inativos (fallback 403/404 da R14).
CREATE FUNCTION public.app_user_memberships()
RETURNS TABLE (company_id uuid, account_id uuid, link_active boolean, company_active boolean)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE v_user uuid := public.app_user_id();
BEGIN
  RETURN QUERY SELECT cu.company_id, c.account_id, cu.status = 'ACTIVE', c.status = 'ACTIVE'
    FROM public.company_users cu JOIN public.companies c ON c.id = cu.company_id
    WHERE cu.user_id = v_user ORDER BY cu.company_id;
END $$;
--> statement-breakpoint
-- Limite de 10 (R7, R20): vínculos ACTIVE do usuário em todas as contratações, em qualquer status de empresa. Só o número.
CREATE FUNCTION public.app_user_company_count(p_user_id uuid) RETURNS integer
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
BEGIN
  PERFORM public.app_context_kind();
  RETURN (SELECT count(*)::int FROM public.company_users cu WHERE cu.user_id = p_user_id AND cu.status = 'ACTIVE');
END $$;
--> statement-breakpoint
-- Aceite de convite (R7, R16). Status e validade são conferidos no TS, sob trava. O cast mantém o índice único de token_hash.
CREATE FUNCTION public.app_resolve_invitation(p_token_hash text)
RETURNS TABLE (invitation_id uuid, account_id uuid)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
BEGIN
  PERFORM public.app_context_kind();
  RETURN QUERY SELECT ui.id, ui.account_id FROM public.user_invitations ui WHERE ui.token_hash = p_token_hash::char(64) LIMIT 1;
END $$;
--> statement-breakpoint
-- Formulário público (R7, R25; exceção 1 da Spec 04 antecipada, D1).
CREATE FUNCTION public.app_resolve_public_form(p_slug text)
RETURNS TABLE (form_id uuid, company_id uuid)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
BEGIN
  PERFORM public.app_context_kind();
  RETURN QUERY SELECT f.id, f.company_id FROM public.crm_forms f WHERE f.slug = p_slug AND f.deleted_at IS NULL LIMIT 1;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.app_company_ids_or_empty() FROM PUBLIC;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.app_account_ids() FROM PUBLIC;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.app_user_memberships() FROM PUBLIC;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.app_user_company_count(uuid) FROM PUBLIC;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.app_resolve_invitation(text) FROM PUBLIC;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.app_resolve_public_form(text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.app_company_ids_or_empty(), public.app_account_ids(), public.app_user_memberships(),
  public.app_user_company_count(uuid), public.app_resolve_invitation(text), public.app_resolve_public_form(text) TO gestaonf_app;
--> statement-breakpoint
-- R6 (D7): com FORCE, o dono também passa pelo RLS; as funções DEFINER leem estas tabelas como dono.
DO $$
DECLARE t text; o text;
BEGIN
  FOREACH t IN ARRAY ARRAY['companies', 'company_users'] LOOP
    SELECT pg_get_userbyid(c.relowner) INTO o FROM pg_class c WHERE c.oid = ('public.' || t)::regclass;
    EXECUTE format('CREATE POLICY %I ON public.%I FOR SELECT TO %I USING (true)', t || '_owner_definer', t, o);
  END LOOP;
END $$;
--> statement-breakpoint
CREATE POLICY companies_app ON public.companies FOR ALL TO gestaonf_app
  USING (id = ANY ((SELECT public.app_company_ids_or_empty())::uuid[]) OR account_id = ANY ((SELECT public.app_account_ids())::uuid[]))
  WITH CHECK (id = ANY ((SELECT public.app_company_ids_or_empty())::uuid[]) OR account_id = ANY ((SELECT public.app_account_ids())::uuid[]));
--> statement-breakpoint
CREATE POLICY companies_system ON public.companies FOR ALL TO gestaonf_system USING (true) WITH CHECK (true);
--> statement-breakpoint
-- R8: o WITH CHECK de companies não pode citar accounts; a troca de contratação é recusada aqui, em todos os papéis.
CREATE FUNCTION public.companies_account_immutable() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  RAISE EXCEPTION 'companies_account_immutable' USING ERRCODE = '23514';
END $$;
--> statement-breakpoint
CREATE TRIGGER companies_account_immutable BEFORE UPDATE OF account_id ON public.companies FOR EACH ROW
  WHEN (NEW.account_id IS DISTINCT FROM OLD.account_id) EXECUTE FUNCTION public.companies_account_immutable();
--> statement-breakpoint
CREATE POLICY company_users_app ON public.company_users FOR ALL TO gestaonf_app
  USING (company_id = ANY ((SELECT public.app_company_ids_or_empty())::uuid[])
    OR company_id IN (SELECT c.id FROM public.companies c WHERE c.account_id = ANY ((SELECT public.app_account_ids())::uuid[])))
  WITH CHECK (company_id = ANY ((SELECT public.app_company_ids_or_empty())::uuid[])
    OR company_id IN (SELECT c.id FROM public.companies c WHERE c.account_id = ANY ((SELECT public.app_account_ids())::uuid[])));
--> statement-breakpoint
CREATE POLICY company_users_system ON public.company_users FOR ALL TO gestaonf_system USING (true) WITH CHECK (true);
--> statement-breakpoint
CREATE POLICY accounts_app ON public.accounts FOR SELECT TO gestaonf_app
  USING (owner_user_id = (SELECT public.app_user_id()) OR id = ANY ((SELECT public.app_account_ids())::uuid[])
    OR id IN (SELECT c.account_id FROM public.companies c));
--> statement-breakpoint
CREATE POLICY accounts_app_insert ON public.accounts FOR INSERT TO gestaonf_app
  WITH CHECK (owner_user_id = (SELECT public.app_user_id()) OR id = ANY ((SELECT public.app_account_ids())::uuid[]));
--> statement-breakpoint
-- USING com o titular: o FOR UPDATE do owner(..., lock) passa por ele. Gravação só em job com a contratação (R19).
CREATE POLICY accounts_app_update ON public.accounts FOR UPDATE TO gestaonf_app
  USING (owner_user_id = (SELECT public.app_user_id()) OR id = ANY ((SELECT public.app_account_ids())::uuid[]))
  WITH CHECK ((SELECT public.app_context_kind()) = 'job' AND id = ANY ((SELECT public.app_account_ids())::uuid[]));
--> statement-breakpoint
CREATE POLICY accounts_system ON public.accounts FOR ALL TO gestaonf_system USING (true) WITH CHECK (true);
--> statement-breakpoint
CREATE POLICY account_subscriptions_app ON public.account_subscriptions FOR SELECT TO gestaonf_app
  USING (account_id = ANY ((SELECT public.app_account_ids())::uuid[])
    OR account_id IN (SELECT a.id FROM public.accounts a WHERE a.owner_user_id = (SELECT public.app_user_id()))
    OR account_id IN (SELECT c.account_id FROM public.companies c));
--> statement-breakpoint
CREATE POLICY account_subscriptions_app_insert ON public.account_subscriptions FOR INSERT TO gestaonf_app
  WITH CHECK (account_id = ANY ((SELECT public.app_account_ids())::uuid[])
    OR account_id IN (SELECT a.id FROM public.accounts a WHERE a.owner_user_id = (SELECT public.app_user_id())));
--> statement-breakpoint
-- USING com o titular: o FOR UPDATE do owner(..., lock) passa por ele. Gravação só em job com a contratação (R19).
CREATE POLICY account_subscriptions_app_update ON public.account_subscriptions FOR UPDATE TO gestaonf_app
  USING (account_id = ANY ((SELECT public.app_account_ids())::uuid[])
    OR account_id IN (SELECT a.id FROM public.accounts a WHERE a.owner_user_id = (SELECT public.app_user_id())))
  WITH CHECK ((SELECT public.app_context_kind()) = 'job' AND account_id = ANY ((SELECT public.app_account_ids())::uuid[]));
--> statement-breakpoint
CREATE POLICY account_subscriptions_system ON public.account_subscriptions FOR ALL TO gestaonf_system USING (true) WITH CHECK (true);
--> statement-breakpoint
CREATE POLICY account_members_app ON public.account_members FOR SELECT TO gestaonf_app
  USING (account_id = ANY ((SELECT public.app_account_ids())::uuid[])
    OR (user_id = (SELECT public.app_user_id()) AND account_id IN (SELECT c.account_id FROM public.companies c)));
--> statement-breakpoint
CREATE POLICY account_members_app_insert ON public.account_members FOR INSERT TO gestaonf_app
  WITH CHECK (account_id = ANY ((SELECT public.app_account_ids())::uuid[]));
--> statement-breakpoint
CREATE POLICY account_members_app_update ON public.account_members FOR UPDATE TO gestaonf_app
  USING (account_id = ANY ((SELECT public.app_account_ids())::uuid[]))
  WITH CHECK (account_id = ANY ((SELECT public.app_account_ids())::uuid[]));
--> statement-breakpoint
CREATE POLICY account_members_system ON public.account_members FOR ALL TO gestaonf_system USING (true) WITH CHECK (true);
--> statement-breakpoint
ALTER TABLE public.companies ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE public.companies FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE public.company_users ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE public.company_users FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE public.accounts ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE public.accounts FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE public.account_subscriptions ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE public.account_subscriptions FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE public.account_members ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE public.account_members FORCE ROW LEVEL SECURITY;
