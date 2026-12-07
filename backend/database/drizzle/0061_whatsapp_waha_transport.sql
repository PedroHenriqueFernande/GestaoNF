ALTER TABLE "nero_conversations" DROP CONSTRAINT "nero_conversations_reason_chk";--> statement-breakpoint
ALTER TABLE "whatsapp_connections" ALTER COLUMN "meta_app_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "whatsapp_connections" ALTER COLUMN "messaging_account_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "whatsapp_connections" ALTER COLUMN "phone_number_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "whatsapp_connections" ALTER COLUMN "graph_api_version" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "whatsapp_inbox_events" ALTER COLUMN "provider_message_id" SET DATA TYPE varchar(256);--> statement-breakpoint
ALTER TABLE "whatsapp_inbox_events" ALTER COLUMN "sender_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "whatsapp_outbound_messages" ALTER COLUMN "provider_message_id" SET DATA TYPE varchar(256);--> statement-breakpoint
ALTER TABLE "whatsapp_status_events" ALTER COLUMN "provider_message_id" SET DATA TYPE varchar(256);--> statement-breakpoint
ALTER TABLE "nero_conversations" ADD COLUMN "activation_id" uuid;--> statement-breakpoint
ALTER TABLE "whatsapp_connections" ADD COLUMN "provider" varchar(8) DEFAULT 'META' NOT NULL;--> statement-breakpoint
ALTER TABLE "whatsapp_connections" ADD COLUMN "waha_session" varchar(80);--> statement-breakpoint
ALTER TABLE "whatsapp_connections" ADD COLUMN "waha_account_id" varchar(120);--> statement-breakpoint
ALTER TABLE "whatsapp_connections" ADD COLUMN "activation_id" uuid;--> statement-breakpoint
ALTER TABLE "whatsapp_connections" ADD COLUMN "activated_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "whatsapp_inbox_events" ADD COLUMN "sender_resolution" varchar(12) DEFAULT 'RESOLVED' NOT NULL;--> statement-breakpoint
ALTER TABLE "whatsapp_inbox_events" ADD COLUMN "activation_id" uuid;--> statement-breakpoint
ALTER TABLE "whatsapp_inbox_events" ADD COLUMN "chat_id" varchar(120);--> statement-breakpoint
ALTER TABLE "whatsapp_inbox_events" ADD COLUMN "provider_occurred_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "whatsapp_link_challenges" ADD COLUMN "activation_id" uuid;--> statement-breakpoint
ALTER TABLE "whatsapp_outbound_messages" ADD COLUMN "chat_id" varchar(120);--> statement-breakpoint
ALTER TABLE "whatsapp_outbound_messages" ADD COLUMN "activation_id" uuid;--> statement-breakpoint
ALTER TABLE "whatsapp_status_events" ADD COLUMN "activation_id" uuid;--> statement-breakpoint
CREATE UNIQUE INDEX "whatsapp_connections_platform_activation_uq" ON "whatsapp_connections" USING btree ("environment") WHERE "whatsapp_connections"."ownership" = 'PLATFORM' AND "whatsapp_connections"."activation_id" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "whatsapp_connections" ADD CONSTRAINT "whatsapp_connections_environment_waha_uq" UNIQUE("environment","waha_session","waha_account_id");--> statement-breakpoint
ALTER TABLE "nero_conversations" ADD CONSTRAINT "nero_conversations_reason_chk" CHECK ("nero_conversations"."closed_reason" IS NULL OR "nero_conversations"."closed_reason" IN ('IDLE', 'NEW_TOPIC', 'COMPANY_SWITCH', 'LINK_REVOKED', 'TRANSPORT_SWITCH'));--> statement-breakpoint
ALTER TABLE "whatsapp_connections" ADD CONSTRAINT "whatsapp_connections_provider_chk" CHECK ("whatsapp_connections"."provider" IN ('META', 'WAHA'));--> statement-breakpoint
ALTER TABLE "whatsapp_connections" ADD CONSTRAINT "whatsapp_connections_meta_fields_chk" CHECK ("whatsapp_connections"."provider" <> 'META' OR ("whatsapp_connections"."meta_app_id" IS NOT NULL AND "whatsapp_connections"."messaging_account_id" IS NOT NULL AND "whatsapp_connections"."phone_number_id" IS NOT NULL AND "whatsapp_connections"."graph_api_version" IS NOT NULL AND "whatsapp_connections"."waha_session" IS NULL AND "whatsapp_connections"."waha_account_id" IS NULL));--> statement-breakpoint
ALTER TABLE "whatsapp_connections" ADD CONSTRAINT "whatsapp_connections_waha_fields_chk" CHECK ("whatsapp_connections"."provider" <> 'WAHA' OR ("whatsapp_connections"."waha_session" IS NOT NULL AND "whatsapp_connections"."waha_account_id" IS NOT NULL AND "whatsapp_connections"."meta_app_id" IS NULL AND "whatsapp_connections"."business_portfolio_id" IS NULL AND "whatsapp_connections"."messaging_account_id" IS NULL AND "whatsapp_connections"."phone_number_id" IS NULL AND "whatsapp_connections"."whatsapp_account_id" IS NULL AND "whatsapp_connections"."graph_api_version" IS NULL));--> statement-breakpoint
ALTER TABLE "whatsapp_connections" ADD CONSTRAINT "whatsapp_connections_activation_chk" CHECK ("whatsapp_connections"."activation_id" IS NULL OR ("whatsapp_connections"."activated_at" IS NOT NULL AND "whatsapp_connections"."status" = 'ACTIVE'));--> statement-breakpoint
ALTER TABLE "whatsapp_inbox_events" ADD CONSTRAINT "whatsapp_inbox_events_sender_resolution_chk" CHECK ("whatsapp_inbox_events"."sender_resolution" IN ('PENDING', 'RESOLVED', 'UNRESOLVED') AND (("whatsapp_inbox_events"."sender_resolution" = 'RESOLVED') = ("whatsapp_inbox_events"."sender_id" IS NOT NULL)));