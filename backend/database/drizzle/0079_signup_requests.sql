CREATE TABLE "signup_requests" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"email_normalized" varchar(254) NOT NULL,
	"name" varchar(200) NOT NULL,
	"password_hash" text,
	"code_hash" char(64) NOT NULL,
	"code_version" integer DEFAULT 1 NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"consumed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "signup_requests_email_normalized_chk" CHECK ("signup_requests"."email_normalized" = lower(btrim("signup_requests"."email_normalized"))),
	CONSTRAINT "signup_requests_name_nonblank_chk" CHECK (length(btrim("signup_requests"."name")) > 0),
	CONSTRAINT "signup_requests_name_trimmed_chk" CHECK ("signup_requests"."name" = btrim("signup_requests"."name")),
	CONSTRAINT "signup_requests_code_version_chk" CHECK ("signup_requests"."code_version" > 0),
	CONSTRAINT "signup_requests_attempts_chk" CHECK ("signup_requests"."attempts" BETWEEN 0 AND 5),
	CONSTRAINT "signup_requests_password_chk" CHECK (("signup_requests"."consumed_at" IS NULL) = ("signup_requests"."password_hash" IS NOT NULL))
);
--> statement-breakpoint
UPDATE "users" SET "email_verified_at" = "created_at" WHERE "email_verified_at" IS NULL;--> statement-breakpoint
ALTER TABLE "users" ALTER COLUMN "email_verified_at" SET NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "signup_requests_active_email_uq" ON "signup_requests" USING btree ("email_normalized") WHERE "signup_requests"."consumed_at" IS NULL;--> statement-breakpoint
CREATE INDEX "signup_requests_expires_idx" ON "signup_requests" USING btree ("expires_at");