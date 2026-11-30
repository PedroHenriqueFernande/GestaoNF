CREATE TABLE "crm_forms" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"name" varchar(200) NOT NULL,
	"slug" varchar(60) NOT NULL,
	"public_title" varchar(200),
	"description" varchar(1000),
	"fields" jsonb NOT NULL,
	"thank_you_message" varchar(500),
	"privacy_policy_url" varchar(500),
	"status" varchar(10) DEFAULT 'ACTIVE' NOT NULL,
	"created_by_user_id" uuid,
	"updated_by_user_id" uuid,
	"deleted_at" timestamp with time zone,
	"deleted_by_user_id" uuid,
	"command_namespace" varchar(160) NOT NULL,
	"idempotency_key" varchar(128) NOT NULL,
	"request_hash" char(64) NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "crm_forms_company_id_uq" UNIQUE("company_id","id"),
	CONSTRAINT "crm_forms_slug_uq" UNIQUE("slug"),
	CONSTRAINT "crm_forms_command_uq" UNIQUE("company_id","command_namespace","idempotency_key"),
	CONSTRAINT "crm_forms_name_chk" CHECK (length(btrim("crm_forms"."name")) > 0),
	CONSTRAINT "crm_forms_slug_chk" CHECK ("crm_forms"."slug" ~ '^[a-z0-9][a-z0-9-]{1,58}[a-z0-9]$'),
	CONSTRAINT "crm_forms_fields_chk" CHECK (jsonb_typeof("crm_forms"."fields") = 'array'),
	CONSTRAINT "crm_forms_status_chk" CHECK ("crm_forms"."status" IN ('ACTIVE','INACTIVE')),
	CONSTRAINT "crm_forms_privacy_url_chk" CHECK ("crm_forms"."privacy_policy_url" IS NULL OR "crm_forms"."privacy_policy_url" LIKE 'https://%'),
	CONSTRAINT "crm_forms_deleted_chk" CHECK (("crm_forms"."deleted_at" IS NULL) = ("crm_forms"."deleted_by_user_id" IS NULL)),
	CONSTRAINT "crm_forms_version_chk" CHECK ("crm_forms"."version" >= 1),
	CONSTRAINT "crm_forms_key_chk" CHECK (length(btrim("crm_forms"."idempotency_key")) > 0 AND "crm_forms"."request_hash" ~ '^[a-f0-9]{64}$')
);
--> statement-breakpoint
CREATE TABLE "public_request_limits" (
	"key" char(64) PRIMARY KEY NOT NULL,
	"started_at" timestamp with time zone NOT NULL,
	"count" integer NOT NULL
);
--> statement-breakpoint
ALTER TABLE "account_members" DROP CONSTRAINT "account_members_permissions_chk";--> statement-breakpoint
ALTER TABLE "user_invitations" DROP CONSTRAINT "user_invitations_permissions_chk";--> statement-breakpoint
ALTER TABLE "crm_lead_entries" ADD COLUMN "form_id" uuid;--> statement-breakpoint
ALTER TABLE "crm_lead_entries" ADD COLUMN "form_response" jsonb;--> statement-breakpoint
ALTER TABLE "crm_forms" ADD CONSTRAINT "crm_forms_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "crm_forms" ADD CONSTRAINT "crm_forms_creator_fk" FOREIGN KEY ("company_id","created_by_user_id") REFERENCES "public"."company_users"("company_id","user_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "crm_forms" ADD CONSTRAINT "crm_forms_updater_fk" FOREIGN KEY ("company_id","updated_by_user_id") REFERENCES "public"."company_users"("company_id","user_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "crm_forms" ADD CONSTRAINT "crm_forms_deleter_fk" FOREIGN KEY ("company_id","deleted_by_user_id") REFERENCES "public"."company_users"("company_id","user_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "crm_forms_list_idx" ON "crm_forms" USING btree ("company_id","updated_at" DESC NULLS LAST,"id" DESC NULLS LAST) WHERE "crm_forms"."deleted_at" IS NULL;--> statement-breakpoint
CREATE INDEX "public_request_limits_started_idx" ON "public_request_limits" USING btree ("started_at");--> statement-breakpoint
ALTER TABLE "crm_lead_entries" ADD CONSTRAINT "crm_entries_form_fk" FOREIGN KEY ("company_id","form_id") REFERENCES "public"."crm_forms"("company_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "crm_entries_form_idx" ON "crm_lead_entries" USING btree ("company_id","form_id","received_at" DESC NULLS LAST,"id" DESC NULLS LAST) WHERE "crm_lead_entries"."form_id" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "account_members" ADD CONSTRAINT "account_members_permissions_chk" CHECK ("account_members"."permissions" <@ ARRAY['sales.access','sales.create','sales.edit','sales.delete','sales.change_price','sales.nfse_issue','sales.nfse_cancel','sales.nfse_edit','sales.attachments_view','finance.access','finance.receive','finance.reverse','finance.edit_dates','crm.access','crm.create','crm.edit','crm.archive','crm.assign','agenda.access','agenda.manage','agenda.settings','proposals.access','proposals.manage','proposals.change_price','proposals.convert','proposals.settings','forms.access','forms.create','forms.edit','forms.delete','reports.access','reports.export','customers.access','customers.create','customers.edit','customers.deactivate','customers.export','services.access','services.create','services.edit','services.edit_price','services.deactivate','company.access','company.edit','company.certificate','fiscal.series','fiscal.tax','nero.use','support.assistant']::text[]);--> statement-breakpoint
ALTER TABLE "crm_lead_entries" ADD CONSTRAINT "crm_entries_form_kind_chk" CHECK ("crm_lead_entries"."form_id" IS NULL OR "crm_lead_entries"."capture_kind" = 'FORM');--> statement-breakpoint
ALTER TABLE "crm_lead_entries" ADD CONSTRAINT "crm_entries_form_response_chk" CHECK (("crm_lead_entries"."form_id" IS NULL) = ("crm_lead_entries"."form_response" IS NULL) AND ("crm_lead_entries"."form_response" IS NULL OR jsonb_typeof("crm_lead_entries"."form_response") = 'object'));--> statement-breakpoint
ALTER TABLE "user_invitations" ADD CONSTRAINT "user_invitations_permissions_chk" CHECK ("user_invitations"."permissions" <@ ARRAY['sales.access','sales.create','sales.edit','sales.delete','sales.change_price','sales.nfse_issue','sales.nfse_cancel','sales.nfse_edit','sales.attachments_view','finance.access','finance.receive','finance.reverse','finance.edit_dates','crm.access','crm.create','crm.edit','crm.archive','crm.assign','agenda.access','agenda.manage','agenda.settings','proposals.access','proposals.manage','proposals.change_price','proposals.convert','proposals.settings','forms.access','forms.create','forms.edit','forms.delete','reports.access','reports.export','customers.access','customers.create','customers.edit','customers.deactivate','customers.export','services.access','services.create','services.edit','services.edit_price','services.deactivate','company.access','company.edit','company.certificate','fiscal.series','fiscal.tax','nero.use','support.assistant']::text[]);