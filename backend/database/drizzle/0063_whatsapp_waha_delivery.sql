ALTER TABLE "whatsapp_outbound_messages" DROP CONSTRAINT "whatsapp_outbound_messages_status_chk";--> statement-breakpoint
ALTER TABLE "whatsapp_send_attempts" ADD COLUMN "owner_id" uuid;--> statement-breakpoint
ALTER TABLE "whatsapp_send_attempts" ADD COLUMN "started_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "whatsapp_send_attempts" ADD COLUMN "finished_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "whatsapp_send_attempts" ADD COLUMN "outcome" varchar(16);--> statement-breakpoint
ALTER TABLE "whatsapp_send_attempts" ADD COLUMN "provider_message_id" varchar(256);--> statement-breakpoint
CREATE UNIQUE INDEX "whatsapp_send_attempts_pending_uq" ON "whatsapp_send_attempts" USING btree ("outbound_message_id") WHERE "whatsapp_send_attempts"."owner_id" IS NOT NULL AND "whatsapp_send_attempts"."outcome" IS NULL;--> statement-breakpoint
CREATE INDEX "whatsapp_send_attempts_reconcile_idx" ON "whatsapp_send_attempts" USING btree ("started_at") WHERE "whatsapp_send_attempts"."owner_id" IS NOT NULL AND "whatsapp_send_attempts"."outcome" IS NULL;--> statement-breakpoint
ALTER TABLE "whatsapp_outbound_messages" ADD CONSTRAINT "whatsapp_outbound_messages_status_chk" CHECK ("whatsapp_outbound_messages"."status" IN ('QUEUED', 'SENDING', 'SENT', 'DELIVERED', 'READ', 'FAILED', 'CANCELED', 'UNKNOWN'));--> statement-breakpoint
ALTER TABLE "whatsapp_send_attempts" ADD CONSTRAINT "whatsapp_send_attempts_outcome_chk" CHECK ("whatsapp_send_attempts"."outcome" IS NULL OR "whatsapp_send_attempts"."outcome" IN ('ACCEPTED', 'REJECTED', 'UNKNOWN', 'NOT_SENT'));--> statement-breakpoint
ALTER TABLE "whatsapp_send_attempts" ADD CONSTRAINT "whatsapp_send_attempts_owner_chk" CHECK (("whatsapp_send_attempts"."owner_id" IS NULL) = ("whatsapp_send_attempts"."started_at" IS NULL));