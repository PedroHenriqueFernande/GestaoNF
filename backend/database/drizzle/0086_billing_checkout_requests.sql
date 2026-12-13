CREATE TABLE "billing_checkout_requests" (
	"user_id" uuid NOT NULL,
	"request_key" varchar(200) NOT NULL,
	"request_hash" char(64) NOT NULL,
	"plan_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "billing_checkout_requests_pk" PRIMARY KEY("user_id","request_key")
);
--> statement-breakpoint
ALTER TABLE "company_plans" DROP CONSTRAINT "company_plans_request_uq";--> statement-breakpoint
ALTER TABLE "company_plans" DROP CONSTRAINT "company_plans_request_chk";--> statement-breakpoint
ALTER TABLE "billing_checkout_requests" ADD CONSTRAINT "billing_checkout_requests_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "billing_checkout_requests" ADD CONSTRAINT "billing_checkout_requests_plan_id_company_plans_id_fk" FOREIGN KEY ("plan_id") REFERENCES "public"."company_plans"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "billing_checkout_requests_plan_idx" ON "billing_checkout_requests" USING btree ("plan_id");--> statement-breakpoint
ALTER TABLE "company_plans" DROP COLUMN "request_key";--> statement-breakpoint
ALTER TABLE "company_plans" DROP COLUMN "request_hash";