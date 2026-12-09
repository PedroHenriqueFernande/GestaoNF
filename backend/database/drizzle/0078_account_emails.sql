CREATE TABLE "password_reset_tokens" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"token_hash" char(64) NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"consumed_at" timestamp with time zone,
	"superseded_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "password_reset_tokens_token_hash_uq" UNIQUE("token_hash")
);
--> statement-breakpoint
ALTER TABLE "email_messages" DROP CONSTRAINT "email_messages_content_chk";--> statement-breakpoint
ALTER TABLE "email_messages" ALTER COLUMN "company_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "email_messages" ALTER COLUMN "created_by_user_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "email_messages" ADD COLUMN "sensitive_ref" varchar(120);--> statement-breakpoint
ALTER TABLE "password_reset_tokens" ADD CONSTRAINT "password_reset_tokens_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "password_reset_tokens_active_user_uq" ON "password_reset_tokens" USING btree ("user_id") WHERE "password_reset_tokens"."consumed_at" IS NULL AND "password_reset_tokens"."superseded_at" IS NULL;--> statement-breakpoint
CREATE INDEX "password_reset_tokens_expires_idx" ON "password_reset_tokens" USING btree ("expires_at");--> statement-breakpoint
CREATE UNIQUE INDEX "email_messages_account_request_uq" ON "email_messages" USING btree ("request_key") WHERE "email_messages"."company_id" IS NULL;--> statement-breakpoint
CREATE INDEX "email_messages_account_created_idx" ON "email_messages" USING btree ("created_at") WHERE "email_messages"."company_id" IS NULL;--> statement-breakpoint
ALTER TABLE "email_messages" ADD CONSTRAINT "email_messages_account_purpose_chk" CHECK (("email_messages"."company_id" IS NULL) = ("email_messages"."purpose" IN ('SIGNUP_CODE','SIGNUP_EXISTING_ACCOUNT','PASSWORD_RESET','PASSWORD_CHANGED')));--> statement-breakpoint
ALTER TABLE "email_messages" ADD CONSTRAINT "email_messages_account_author_chk" CHECK (("email_messages"."company_id" IS NULL) = ("email_messages"."created_by_user_id" IS NULL));--> statement-breakpoint
ALTER TABLE "email_messages" ADD CONSTRAINT "email_messages_sensitive_source_chk" CHECK ("email_messages"."invitation_id" IS NULL OR "email_messages"."sensitive_ref" IS NULL);--> statement-breakpoint
ALTER TABLE "email_messages" ADD CONSTRAINT "email_messages_content_chk" CHECK (("email_messages"."invitation_id" IS NULL AND "email_messages"."sensitive_ref" IS NULL AND "email_messages"."text_body" IS NOT NULL AND "email_messages"."html_body" IS NOT NULL AND "email_messages"."encrypted_payload" IS NULL) OR (("email_messages"."invitation_id" IS NOT NULL OR "email_messages"."sensitive_ref" IS NOT NULL) AND "email_messages"."text_body" IS NULL AND "email_messages"."html_body" IS NULL AND (("email_messages"."encrypted_payload" IS NOT NULL AND "email_messages"."encryption_key_id" IS NOT NULL) OR "email_messages"."send_status" IN ('ACCEPTED','FAILED','UNKNOWN','CANCELED'))));