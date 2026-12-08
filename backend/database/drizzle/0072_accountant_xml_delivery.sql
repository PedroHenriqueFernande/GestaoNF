CREATE TABLE "accountant_xml_deliveries" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"period" date NOT NULL,
	"trigger" varchar(16) NOT NULL,
	"requested_by_user_id" uuid,
	"request_key" uuid,
	"request_hash" char(64),
	"recipient" varchar(254) NOT NULL,
	"document_count" integer NOT NULL,
	"zip_size_bytes" integer,
	"status" varchar(16) NOT NULL,
	"failure_code" varchar(40),
	"email_message_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "accountant_xml_deliveries_request_key_uq" UNIQUE("company_id","request_key"),
	CONSTRAINT "accountant_xml_deliveries_period_chk" CHECK (extract(day from "accountant_xml_deliveries"."period") = 1),
	CONSTRAINT "accountant_xml_deliveries_trigger_chk" CHECK ("accountant_xml_deliveries"."trigger" IN ('MANUAL','AUTOMATIC')),
	CONSTRAINT "accountant_xml_deliveries_manual_chk" CHECK (("accountant_xml_deliveries"."trigger" = 'MANUAL') = ("accountant_xml_deliveries"."requested_by_user_id" IS NOT NULL AND "accountant_xml_deliveries"."request_key" IS NOT NULL AND "accountant_xml_deliveries"."request_hash" IS NOT NULL)),
	CONSTRAINT "accountant_xml_deliveries_status_chk" CHECK ("accountant_xml_deliveries"."status" IN ('QUEUED','EMPTY','FAILED')),
	CONSTRAINT "accountant_xml_deliveries_queued_chk" CHECK (("accountant_xml_deliveries"."status" = 'QUEUED') = ("accountant_xml_deliveries"."email_message_id" IS NOT NULL)),
	CONSTRAINT "accountant_xml_deliveries_failed_chk" CHECK (("accountant_xml_deliveries"."status" = 'FAILED') = ("accountant_xml_deliveries"."failure_code" IS NOT NULL)),
	CONSTRAINT "accountant_xml_deliveries_failure_code_chk" CHECK ("accountant_xml_deliveries"."failure_code" IS NULL OR "accountant_xml_deliveries"."failure_code" IN ('TOO_LARGE','RECIPIENT_NOT_ALLOWED','RECIPIENT_SUPPRESSED','SENDER_UNAVAILABLE')),
	CONSTRAINT "accountant_xml_deliveries_count_chk" CHECK ("accountant_xml_deliveries"."document_count" >= 0 AND ("accountant_xml_deliveries"."status" <> 'EMPTY' OR "accountant_xml_deliveries"."document_count" = 0)),
	CONSTRAINT "accountant_xml_deliveries_manual_status_chk" CHECK ("accountant_xml_deliveries"."trigger" = 'AUTOMATIC' OR "accountant_xml_deliveries"."status" = 'QUEUED')
);
--> statement-breakpoint
CREATE TABLE "email_attachments" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"email_message_id" uuid NOT NULL,
	"filename" varchar(180) NOT NULL,
	"content_type" varchar(80) NOT NULL,
	"content" "bytea" NOT NULL,
	"size_bytes" integer NOT NULL,
	"sha256" char(64) NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "email_attachments_message_filename_uq" UNIQUE("email_message_id","filename"),
	CONSTRAINT "email_attachments_size_chk" CHECK ("email_attachments"."size_bytes" BETWEEN 1 AND 10485760),
	CONSTRAINT "email_attachments_filename_chk" CHECK (length(btrim("email_attachments"."filename")) > 0)
);
--> statement-breakpoint
ALTER TABLE "account_members" DROP CONSTRAINT "account_members_permissions_chk";--> statement-breakpoint
ALTER TABLE "user_invitations" DROP CONSTRAINT "user_invitations_permissions_chk";--> statement-breakpoint
ALTER TABLE "companies" ADD COLUMN "accounting_email" varchar(254);--> statement-breakpoint
ALTER TABLE "accountant_xml_deliveries" ADD CONSTRAINT "accountant_xml_deliveries_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "accountant_xml_deliveries" ADD CONSTRAINT "accountant_xml_deliveries_requested_by_user_id_users_id_fk" FOREIGN KEY ("requested_by_user_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "accountant_xml_deliveries" ADD CONSTRAINT "accountant_xml_deliveries_email_message_id_email_messages_id_fk" FOREIGN KEY ("email_message_id") REFERENCES "public"."email_messages"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "email_attachments" ADD CONSTRAINT "email_attachments_email_message_id_email_messages_id_fk" FOREIGN KEY ("email_message_id") REFERENCES "public"."email_messages"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "accountant_xml_deliveries_auto_uq" ON "accountant_xml_deliveries" USING btree ("company_id","period") WHERE "accountant_xml_deliveries"."trigger" = 'AUTOMATIC';--> statement-breakpoint
CREATE INDEX "accountant_xml_deliveries_company_created_idx" ON "accountant_xml_deliveries" USING btree ("company_id","created_at" DESC NULLS LAST,"id" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "nfse_documents_company_env_authorized_idx" ON "nfse_documents" USING btree ("company_id","environment","authorized_at");--> statement-breakpoint
ALTER TABLE "account_members" ADD CONSTRAINT "account_members_permissions_chk" CHECK ("account_members"."permissions" <@ ARRAY['sales.access','sales.create','sales.edit','sales.delete','sales.change_price','sales.nfse_issue','sales.nfse_cancel','sales.nfse_edit','sales.attachments_view','finance.access','finance.receive','finance.reverse','finance.edit_dates','finance.manual_create','finance.manual_settle','finance.manual_reverse','crm.access','crm.create','crm.edit','crm.archive','crm.assign','agenda.access','agenda.manage','agenda.settings','proposals.access','proposals.manage','proposals.change_price','proposals.convert','proposals.settings','forms.access','forms.create','forms.edit','forms.delete','reports.access','reports.export','customers.access','customers.create','customers.edit','customers.deactivate','customers.export','services.access','services.create','services.edit','services.edit_price','services.deactivate','company.access','company.edit','company.certificate','fiscal.series','fiscal.tax','fiscal.xml_export','nero.use','support.assistant']::text[]);--> statement-breakpoint
ALTER TABLE "user_invitations" ADD CONSTRAINT "user_invitations_permissions_chk" CHECK ("user_invitations"."permissions" <@ ARRAY['sales.access','sales.create','sales.edit','sales.delete','sales.change_price','sales.nfse_issue','sales.nfse_cancel','sales.nfse_edit','sales.attachments_view','finance.access','finance.receive','finance.reverse','finance.edit_dates','finance.manual_create','finance.manual_settle','finance.manual_reverse','crm.access','crm.create','crm.edit','crm.archive','crm.assign','agenda.access','agenda.manage','agenda.settings','proposals.access','proposals.manage','proposals.change_price','proposals.convert','proposals.settings','forms.access','forms.create','forms.edit','forms.delete','reports.access','reports.export','customers.access','customers.create','customers.edit','customers.deactivate','customers.export','services.access','services.create','services.edit','services.edit_price','services.deactivate','company.access','company.edit','company.certificate','fiscal.series','fiscal.tax','fiscal.xml_export','nero.use','support.assistant']::text[]);