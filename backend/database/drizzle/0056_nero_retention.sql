ALTER TABLE "assistant_actions" ADD COLUMN "redacted_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "assistant_runs" ADD COLUMN "redacted_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "whatsapp_inbox_events" ADD COLUMN "redacted_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "whatsapp_outbound_messages" ADD COLUMN "redacted_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "whatsapp_requests" ADD COLUMN "redacted_at" timestamp with time zone;--> statement-breakpoint
CREATE INDEX "assistant_actions_retention_idx" ON "assistant_actions" USING btree ("created_at") WHERE "assistant_actions"."redacted_at" IS NULL;--> statement-breakpoint
CREATE INDEX "assistant_runs_retention_idx" ON "assistant_runs" USING btree ("started_at") WHERE "assistant_runs"."redacted_at" IS NULL;--> statement-breakpoint
CREATE INDEX "whatsapp_inbox_events_retention_idx" ON "whatsapp_inbox_events" USING btree ("received_at") WHERE "whatsapp_inbox_events"."redacted_at" IS NULL;--> statement-breakpoint
CREATE INDEX "whatsapp_outbound_messages_retention_idx" ON "whatsapp_outbound_messages" USING btree ("created_at") WHERE "whatsapp_outbound_messages"."redacted_at" IS NULL;--> statement-breakpoint
CREATE INDEX "whatsapp_requests_retention_idx" ON "whatsapp_requests" USING btree ("created_at") WHERE "whatsapp_requests"."redacted_at" IS NULL;--> statement-breakpoint
ALTER TABLE "assistant_actions" ADD CONSTRAINT "assistant_actions_redacted_chk" CHECK ("assistant_actions"."redacted_at" IS NULL OR ("assistant_actions"."arguments" = '{}'::jsonb AND "assistant_actions"."operations" IS NULL));--> statement-breakpoint
ALTER TABLE "assistant_runs" ADD CONSTRAINT "assistant_runs_redacted_chk" CHECK ("assistant_runs"."redacted_at" IS NULL OR ("assistant_runs"."response_text" IS NULL AND "assistant_runs"."error_message" IS NULL));--> statement-breakpoint
ALTER TABLE "whatsapp_inbox_events" ADD CONSTRAINT "whatsapp_inbox_events_redacted_chk" CHECK ("whatsapp_inbox_events"."redacted_at" IS NULL OR ("whatsapp_inbox_events"."message_text" IS NULL AND "whatsapp_inbox_events"."payload" = '{}'::jsonb AND "whatsapp_inbox_events"."processing_error" IS NULL));