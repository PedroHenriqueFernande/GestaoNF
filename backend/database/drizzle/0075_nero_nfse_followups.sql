CREATE TABLE "nero_nfse_followups" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"assistant_action_id" uuid NOT NULL,
	"link_id" uuid NOT NULL,
	"company_link_id" uuid NOT NULL,
	"conversation_id" uuid NOT NULL,
	"origin_inbox_event_id" uuid NOT NULL,
	"kind" varchar(16) NOT NULL,
	"emission_request_id" uuid,
	"document_event_id" uuid,
	"status" varchar(16) DEFAULT 'PENDING' NOT NULL,
	"outcome" varchar(24),
	"waiting_notice_at" timestamp with time zone,
	"closed_at" timestamp with time zone,
	"failures" smallint DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "nero_nfse_followups_emission_uq" UNIQUE("emission_request_id"),
	CONSTRAINT "nero_nfse_followups_event_uq" UNIQUE("document_event_id"),
	CONSTRAINT "nero_nfse_followups_kind_chk" CHECK ("nero_nfse_followups"."kind" IN ('ISSUE', 'SUBSTITUTION', 'CANCELLATION')),
	CONSTRAINT "nero_nfse_followups_target_chk" CHECK (("nero_nfse_followups"."kind" = 'CANCELLATION' AND "nero_nfse_followups"."document_event_id" IS NOT NULL AND "nero_nfse_followups"."emission_request_id" IS NULL) OR ("nero_nfse_followups"."kind" IN ('ISSUE', 'SUBSTITUTION') AND "nero_nfse_followups"."emission_request_id" IS NOT NULL AND "nero_nfse_followups"."document_event_id" IS NULL)),
	CONSTRAINT "nero_nfse_followups_status_chk" CHECK ("nero_nfse_followups"."status" IN ('PENDING', 'DONE', 'EXPIRED', 'CANCELED')),
	CONSTRAINT "nero_nfse_followups_closed_chk" CHECK (("nero_nfse_followups"."status" = 'PENDING') = ("nero_nfse_followups"."closed_at" IS NULL)),
	CONSTRAINT "nero_nfse_followups_outcome_chk" CHECK ("nero_nfse_followups"."outcome" IS NULL OR "nero_nfse_followups"."outcome" IN ('AUTHORIZED', 'PARTIAL', 'REJECTED', 'CANCELLED', 'CANCEL_REJECTED', 'EXPIRED', 'ACCESS_REVOKED', 'FAILED')),
	CONSTRAINT "nero_nfse_followups_failures_chk" CHECK ("nero_nfse_followups"."failures" >= 0)
);
--> statement-breakpoint
ALTER TABLE "nero_nfse_followups" ADD CONSTRAINT "nero_nfse_followups_assistant_action_id_assistant_actions_id_fk" FOREIGN KEY ("assistant_action_id") REFERENCES "public"."assistant_actions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "nero_nfse_followups" ADD CONSTRAINT "nero_nfse_followups_origin_inbox_event_id_whatsapp_inbox_events_id_fk" FOREIGN KEY ("origin_inbox_event_id") REFERENCES "public"."whatsapp_inbox_events"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "nero_nfse_followups" ADD CONSTRAINT "nero_nfse_followups_emission_fk" FOREIGN KEY ("company_id","emission_request_id") REFERENCES "public"."nfse_emission_requests"("company_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "nero_nfse_followups" ADD CONSTRAINT "nero_nfse_followups_event_fk" FOREIGN KEY ("company_id","document_event_id") REFERENCES "public"."nfse_document_events"("company_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "nero_nfse_followups_pending_idx" ON "nero_nfse_followups" USING btree ("created_at") WHERE "nero_nfse_followups"."status" = 'PENDING';