GRANT USAGE ON SCHEMA public TO gestaonf_app, gestaonf_system;--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO gestaonf_app, gestaonf_system;--> statement-breakpoint
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO gestaonf_app, gestaonf_system;--> statement-breakpoint
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO gestaonf_app, gestaonf_system;--> statement-breakpoint
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO gestaonf_app, gestaonf_system;--> statement-breakpoint
CREATE FUNCTION public.app_context_kind() RETURNS text
  LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path = pg_catalog AS $$
DECLARE k text := current_setting('app.context', true);
BEGIN
  IF k IS NULL OR k = '' THEN RAISE EXCEPTION 'rls_context_missing' USING ERRCODE = '42501'; END IF;
  RETURN k;
END $$;--> statement-breakpoint
CREATE FUNCTION public.app_user_id() RETURNS uuid
  LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path = pg_catalog AS $$
BEGIN
  PERFORM public.app_context_kind();
  RETURN NULLIF(current_setting('app.user_id', true), '')::uuid;
END $$;--> statement-breakpoint
CREATE FUNCTION public.app_company_ids() RETURNS uuid[]
  LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path = pg_catalog AS $$
DECLARE ids uuid[];
BEGIN
  PERFORM public.app_context_kind();
  ids := NULLIF(current_setting('app.company_ids', true), '')::uuid[];
  IF ids IS NULL OR cardinality(ids) = 0 THEN
    RAISE EXCEPTION 'rls_company_context_missing' USING ERRCODE = '42501';
  END IF;
  RETURN ids;
END $$;--> statement-breakpoint
REVOKE ALL ON FUNCTION public.app_context_kind(), public.app_user_id(), public.app_company_ids() FROM PUBLIC;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.app_context_kind(), public.app_user_id(), public.app_company_ids() TO gestaonf_app;
