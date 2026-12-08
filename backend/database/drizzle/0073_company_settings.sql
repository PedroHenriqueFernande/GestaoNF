CREATE TABLE "company_settings" (
	"company_id" uuid PRIMARY KEY NOT NULL,
	"cancel_sale_on_nfse_cancel" boolean DEFAULT false NOT NULL,
	"accountant_xml_auto_send" boolean DEFAULT true NOT NULL,
	"crm_status_automation" boolean DEFAULT true NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"updated_by_user_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "company_settings_version_chk" CHECK ("company_settings"."version" >= 1)
);
--> statement-breakpoint
ALTER TABLE "company_settings" ADD CONSTRAINT "company_settings_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "company_settings" ADD CONSTRAINT "company_settings_updated_by_user_id_users_id_fk" FOREIGN KEY ("updated_by_user_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
-- Regra E (Spec Configurações D4): qualquer uma das duas flags antigas desligada desliga a automação inteira.
-- Empresas com as duas ligadas, ou sem linha em crm_settings, ficam sem linha e valem os padrões.
INSERT INTO "company_settings" ("company_id", "crm_status_automation")
SELECT "company_id", false FROM "crm_settings"
WHERE NOT ("qualify_opportunity_on_meeting" AND "win_opportunity_on_proposal_conversion");--> statement-breakpoint
ALTER TABLE "nfse_document_events" ADD COLUMN "cancel_sale" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "nfse_document_events" ADD COLUMN "sale_effect" varchar(32);--> statement-breakpoint
ALTER TABLE "nfse_document_events" ADD COLUMN "sale_effect_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "nfse_document_events" ADD CONSTRAINT "nfse_document_events_sale_effect_chk" CHECK ("nfse_document_events"."sale_effect" IS NULL OR "nfse_document_events"."sale_effect" IN ('SALE_CANCELED','SALE_ALREADY_CANCELED','KEPT_NOT_CONFIRMED','KEPT_IN_PROGRESS','KEPT_ACTIVE_NOTES'));--> statement-breakpoint
ALTER TABLE "nfse_document_events" ADD CONSTRAINT "nfse_document_events_sale_effect_cancel_chk" CHECK ("nfse_document_events"."sale_effect" IS NULL OR "nfse_document_events"."cancel_sale");--> statement-breakpoint
ALTER TABLE "nfse_document_events" ADD CONSTRAINT "nfse_document_events_sale_effect_at_chk" CHECK (("nfse_document_events"."sale_effect" IS NULL) = ("nfse_document_events"."sale_effect_at" IS NULL));--> statement-breakpoint
CREATE INDEX "nfse_document_events_sale_effect_pending_idx" ON "nfse_document_events" USING btree ("company_id","processed_at") WHERE "nfse_document_events"."cancel_sale" AND "nfse_document_events"."status" = 'REGISTERED' AND "nfse_document_events"."sale_effect" IS NULL;--> statement-breakpoint
ALTER TABLE "crm_settings" DROP COLUMN "qualify_opportunity_on_meeting";--> statement-breakpoint
ALTER TABLE "crm_settings" DROP COLUMN "win_opportunity_on_proposal_conversion";
