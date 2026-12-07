CREATE TABLE "whatsapp_identity_aliases" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"connection_id" uuid NOT NULL,
	"link_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"alias_chat_id" varchar(120) NOT NULL,
	"source" varchar(16) NOT NULL,
	"status" varchar(16) DEFAULT 'ACTIVE' NOT NULL,
	"revoked_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "whatsapp_identity_aliases_status_chk" CHECK ("whatsapp_identity_aliases"."status" IN ('ACTIVE', 'REVOKED')),
	CONSTRAINT "whatsapp_identity_aliases_revoked_chk" CHECK (("whatsapp_identity_aliases"."status" = 'REVOKED') = ("whatsapp_identity_aliases"."revoked_at" IS NOT NULL)),
	CONSTRAINT "whatsapp_identity_aliases_source_chk" CHECK ("whatsapp_identity_aliases"."source" IN ('CONFIRMATION', 'WAHA_MAPPING')),
	CONSTRAINT "whatsapp_identity_aliases_lid_chk" CHECK ("whatsapp_identity_aliases"."alias_chat_id" ~ '^[0-9]{5,30}@lid$')
);
--> statement-breakpoint
ALTER TABLE "whatsapp_link_challenges" ADD COLUMN "candidate_chat_id" varchar(120);--> statement-breakpoint
ALTER TABLE "whatsapp_identity_aliases" ADD CONSTRAINT "whatsapp_identity_aliases_identity_fk" FOREIGN KEY ("link_id","connection_id","user_id") REFERENCES "public"."whatsapp_links"("id","connection_id","user_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "whatsapp_identity_aliases_active_uq" ON "whatsapp_identity_aliases" USING btree ("connection_id","alias_chat_id") WHERE "whatsapp_identity_aliases"."status" = 'ACTIVE';--> statement-breakpoint
CREATE UNIQUE INDEX "whatsapp_identity_aliases_link_active_uq" ON "whatsapp_identity_aliases" USING btree ("link_id") WHERE "whatsapp_identity_aliases"."status" = 'ACTIVE';