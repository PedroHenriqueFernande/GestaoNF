-- Remove o texto de ajuda dos campos de formulário (chave `help` dentro de crm_forms.fields).
-- O trigger crm_forms_guard recusa UPDATE em formulário excluído, então é desligado só nesta migration
-- (que roda numa transação). version, updated_at e crm_lead_entries.form_response não são alterados.
ALTER TABLE crm_forms DISABLE TRIGGER crm_forms_guard;
--> statement-breakpoint
UPDATE crm_forms
SET fields = (SELECT COALESCE(jsonb_agg(item - 'help' ORDER BY ord), '[]'::jsonb) FROM jsonb_array_elements(fields) WITH ORDINALITY AS t(item, ord))
WHERE EXISTS (SELECT 1 FROM jsonb_array_elements(fields) AS e(item) WHERE item ? 'help');
--> statement-breakpoint
ALTER TABLE crm_forms ENABLE TRIGGER crm_forms_guard;
