-- Spec Formulários de captação §5.1: slug imutável e formulário excluído imutável.
CREATE OR REPLACE FUNCTION crm_form_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.deleted_at IS NOT NULL THEN
    RAISE EXCEPTION 'Deleted form is immutable' USING ERRCODE = '23514';
  END IF;
  IF NEW.slug IS DISTINCT FROM OLD.slug THEN
    RAISE EXCEPTION 'Form slug is immutable' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER crm_forms_guard BEFORE UPDATE ON crm_forms FOR EACH ROW EXECUTE FUNCTION crm_form_guard();
--> statement-breakpoint
-- D23: ADMIN legado já foi mapeado para MANAGER na 0041. O titular recebe tudo pelo resolvedor.
UPDATE account_members
SET permissions = permissions || ARRAY(
      SELECT k FROM unnest(ARRAY['forms.access','forms.create','forms.edit','forms.delete']::text[]) AS k
      WHERE NOT (k = ANY(permissions))),
    version = version + 1,
    updated_at = now()
WHERE role_label IN ('OWNER','MANAGER')
  AND NOT (permissions @> ARRAY['forms.access','forms.create','forms.edit','forms.delete']::text[]);
