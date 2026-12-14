ALTER TABLE "company_logo_files" ADD COLUMN "lease_token" uuid;--> statement-breakpoint
ALTER TABLE "company_logo_files" ADD COLUMN "lease_until" timestamp with time zone;
--> statement-breakpoint
-- Spec RLS 04, R2: slugs ocupados de todas as empresas (o slug é público: é a URL). Só os textos; sem empresa nem ID.
-- A policy crm_forms_owner_definer entra com o FORCE, na migration de RLS da 04 (o F1 reprova policy em tabela pendente).
CREATE FUNCTION public.app_form_slugs_taken(p_prefix text)
RETURNS SETOF text
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
BEGIN
  PERFORM public.app_context_kind();
  RETURN QUERY SELECT f.slug::text FROM public.crm_forms f
    WHERE f.slug LIKE replace(replace(replace(p_prefix, '\', '\\'), '%', '\%'), '_', '\_') || '%';
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.app_form_slugs_taken(text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.app_form_slugs_taken(text) TO gestaonf_app;
--> statement-breakpoint
-- Spec RLS 04, R2b: o envio público resolve o slug inclusive de formulário excluído (replay idempotente de envio aceito).
-- A visualização e a miniatura usam app_resolve_public_form, que filtra os excluídos. Com FORCE, lê por crm_forms_owner_definer.
CREATE FUNCTION public.app_resolve_submission_form(p_slug text)
RETURNS TABLE (form_id uuid, company_id uuid)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
BEGIN
  PERFORM public.app_context_kind();
  RETURN QUERY SELECT f.id, f.company_id FROM public.crm_forms f WHERE f.slug = p_slug LIMIT 1;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.app_resolve_submission_form(text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.app_resolve_submission_form(text) TO gestaonf_app;
