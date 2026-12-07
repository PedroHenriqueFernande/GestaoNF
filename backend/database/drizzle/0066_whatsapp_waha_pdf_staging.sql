CREATE TABLE "whatsapp_waha_pdf_staging" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"environment" varchar(16) NOT NULL,
	"connection_id" uuid NOT NULL,
	"activation_id" uuid NOT NULL,
	"company_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"link_id" uuid NOT NULL,
	"conversation_id" uuid NOT NULL,
	"outbound_message_id" uuid,
	"payload" "bytea",
	"size_bytes" integer NOT NULL,
	"format_version" smallint DEFAULT 1 NOT NULL,
	"key_id" varchar(64) NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"cleared_at" timestamp with time zone,
	"cleared_reason" varchar(24),
	CONSTRAINT "whatsapp_waha_pdf_staging_size_chk" CHECK ("whatsapp_waha_pdf_staging"."size_bytes" > 0 AND "whatsapp_waha_pdf_staging"."size_bytes" <= 26214400),
	CONSTRAINT "whatsapp_waha_pdf_staging_cleared_chk" CHECK (("whatsapp_waha_pdf_staging"."payload" IS NULL) = ("whatsapp_waha_pdf_staging"."cleared_at" IS NOT NULL)),
	CONSTRAINT "whatsapp_waha_pdf_staging_environment_chk" CHECK ("whatsapp_waha_pdf_staging"."environment" IN ('DEVELOPMENT', 'PRODUCTION'))
);
--> statement-breakpoint
ALTER TABLE "whatsapp_waha_pdf_staging" ADD CONSTRAINT "whatsapp_waha_pdf_staging_connection_id_whatsapp_connections_id_fk" FOREIGN KEY ("connection_id") REFERENCES "public"."whatsapp_connections"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "whatsapp_waha_pdf_staging" ADD CONSTRAINT "whatsapp_waha_pdf_staging_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "whatsapp_waha_pdf_staging" ADD CONSTRAINT "whatsapp_waha_pdf_staging_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "whatsapp_waha_pdf_staging" ADD CONSTRAINT "whatsapp_waha_pdf_staging_link_id_whatsapp_links_id_fk" FOREIGN KEY ("link_id") REFERENCES "public"."whatsapp_links"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "whatsapp_waha_pdf_staging" ADD CONSTRAINT "whatsapp_waha_pdf_staging_conversation_id_nero_conversations_id_fk" FOREIGN KEY ("conversation_id") REFERENCES "public"."nero_conversations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "whatsapp_waha_pdf_staging" ADD CONSTRAINT "whatsapp_waha_pdf_staging_outbound_message_id_whatsapp_outbound_messages_id_fk" FOREIGN KEY ("outbound_message_id") REFERENCES "public"."whatsapp_outbound_messages"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "whatsapp_waha_pdf_staging_outbound_uq" ON "whatsapp_waha_pdf_staging" USING btree ("outbound_message_id") WHERE "whatsapp_waha_pdf_staging"."outbound_message_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "whatsapp_waha_pdf_staging_live_idx" ON "whatsapp_waha_pdf_staging" USING btree ("environment","expires_at") WHERE "whatsapp_waha_pdf_staging"."payload" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "whatsapp_waha_pdf_staging_cleared_idx" ON "whatsapp_waha_pdf_staging" USING btree ("cleared_at") WHERE "whatsapp_waha_pdf_staging"."cleared_at" IS NOT NULL;