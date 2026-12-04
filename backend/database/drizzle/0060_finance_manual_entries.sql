CREATE TABLE "finance_manual_commands" (
	"company_id" uuid NOT NULL,
	"idempotency_key" uuid NOT NULL,
	"actor_user_id" uuid NOT NULL,
	"request_hash" char(64) NOT NULL,
	"result" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "finance_manual_commands_pk" PRIMARY KEY("company_id","idempotency_key")
);
--> statement-breakpoint
CREATE TABLE "finance_manual_entries" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"customer_id" uuid NOT NULL,
	"customer_name_snapshot" varchar(200) NOT NULL,
	"type" varchar(7) NOT NULL,
	"total_amount" numeric(15, 2) NOT NULL,
	"installment_count" integer NOT NULL,
	"posted_on" date NOT NULL,
	"notes" varchar(2000),
	"created_by_user_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "finance_manual_entries_company_id_id_uq" UNIQUE("company_id","id"),
	CONSTRAINT "finance_manual_entries_type_chk" CHECK ("finance_manual_entries"."type" IN ('REVENUE', 'EXPENSE')),
	CONSTRAINT "finance_manual_entries_total_amount_chk" CHECK ("finance_manual_entries"."total_amount" > 0 AND "finance_manual_entries"."total_amount" <> 'NaN'::numeric),
	CONSTRAINT "finance_manual_entries_installment_count_chk" CHECK ("finance_manual_entries"."installment_count" BETWEEN 1 AND 100)
);
--> statement-breakpoint
CREATE TABLE "finance_manual_installments" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"entry_id" uuid NOT NULL,
	"number" integer NOT NULL,
	"amount" numeric(15, 2) NOT NULL,
	"due_on" date NOT NULL,
	CONSTRAINT "finance_manual_installments_company_id_id_uq" UNIQUE("company_id","id"),
	CONSTRAINT "finance_manual_installments_entry_number_uq" UNIQUE("company_id","entry_id","number"),
	CONSTRAINT "finance_manual_installments_number_chk" CHECK ("finance_manual_installments"."number" BETWEEN 1 AND 100),
	CONSTRAINT "finance_manual_installments_amount_chk" CHECK ("finance_manual_installments"."amount" > 0 AND "finance_manual_installments"."amount" <> 'NaN'::numeric)
);
--> statement-breakpoint
CREATE TABLE "finance_manual_movements" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"installment_id" uuid NOT NULL,
	"kind" varchar(10) NOT NULL,
	"amount" numeric(15, 2) NOT NULL,
	"effective_on" date NOT NULL,
	"created_by_user_id" uuid NOT NULL,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL,
	"reverses_movement_id" uuid,
	"reason" varchar(100),
	CONSTRAINT "finance_manual_movements_installment_id_uq" UNIQUE("company_id","installment_id","id"),
	CONSTRAINT "finance_manual_movements_amount_chk" CHECK ("finance_manual_movements"."amount" > 0 AND "finance_manual_movements"."amount" <> 'NaN'::numeric),
	CONSTRAINT "finance_manual_movements_kind_chk" CHECK (
    ("finance_manual_movements"."kind" = 'SETTLEMENT' AND "finance_manual_movements"."reverses_movement_id" IS NULL AND "finance_manual_movements"."reason" IS NULL)
    OR ("finance_manual_movements"."kind" = 'REVERSAL' AND "finance_manual_movements"."reverses_movement_id" IS NOT NULL AND "finance_manual_movements"."reverses_movement_id" <> "finance_manual_movements"."id"
      AND "finance_manual_movements"."reason" IS NOT NULL AND length(btrim("finance_manual_movements"."reason")) BETWEEN 3 AND 100)
  )
);
--> statement-breakpoint
ALTER TABLE "account_members" DROP CONSTRAINT "account_members_permissions_chk";--> statement-breakpoint
ALTER TABLE "user_invitations" DROP CONSTRAINT "user_invitations_permissions_chk";--> statement-breakpoint
ALTER TABLE "customers" ADD COLUMN "is_supplier" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "finance_manual_commands" ADD CONSTRAINT "finance_manual_commands_actor_fk" FOREIGN KEY ("company_id","actor_user_id") REFERENCES "public"."company_users"("company_id","user_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "finance_manual_entries" ADD CONSTRAINT "finance_manual_entries_customer_fk" FOREIGN KEY ("company_id","customer_id") REFERENCES "public"."customers"("company_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "finance_manual_entries" ADD CONSTRAINT "finance_manual_entries_creator_fk" FOREIGN KEY ("company_id","created_by_user_id") REFERENCES "public"."company_users"("company_id","user_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "finance_manual_installments" ADD CONSTRAINT "finance_manual_installments_entry_fk" FOREIGN KEY ("company_id","entry_id") REFERENCES "public"."finance_manual_entries"("company_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "finance_manual_movements" ADD CONSTRAINT "finance_manual_movements_installment_fk" FOREIGN KEY ("company_id","installment_id") REFERENCES "public"."finance_manual_installments"("company_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "finance_manual_movements" ADD CONSTRAINT "finance_manual_movements_creator_fk" FOREIGN KEY ("company_id","created_by_user_id") REFERENCES "public"."company_users"("company_id","user_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "finance_manual_movements" ADD CONSTRAINT "finance_manual_movements_original_fk" FOREIGN KEY ("company_id","installment_id","reverses_movement_id") REFERENCES "public"."finance_manual_movements"("company_id","installment_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "finance_manual_entries_company_created_idx" ON "finance_manual_entries" USING btree ("company_id","created_at","id");--> statement-breakpoint
CREATE INDEX "finance_manual_installments_company_due_idx" ON "finance_manual_installments" USING btree ("company_id","due_on","id");--> statement-breakpoint
CREATE UNIQUE INDEX "finance_manual_movements_reversal_uq" ON "finance_manual_movements" USING btree ("company_id","reverses_movement_id") WHERE "finance_manual_movements"."kind" = 'REVERSAL';--> statement-breakpoint
CREATE INDEX "finance_manual_movements_installment_recorded_idx" ON "finance_manual_movements" USING btree ("company_id","installment_id","recorded_at","id");--> statement-breakpoint
ALTER TABLE "account_members" ADD CONSTRAINT "account_members_permissions_chk" CHECK ("account_members"."permissions" <@ ARRAY['sales.access','sales.create','sales.edit','sales.delete','sales.change_price','sales.nfse_issue','sales.nfse_cancel','sales.nfse_edit','sales.attachments_view','finance.access','finance.receive','finance.reverse','finance.edit_dates','finance.manual_create','finance.manual_settle','finance.manual_reverse','crm.access','crm.create','crm.edit','crm.archive','crm.assign','agenda.access','agenda.manage','agenda.settings','proposals.access','proposals.manage','proposals.change_price','proposals.convert','proposals.settings','forms.access','forms.create','forms.edit','forms.delete','reports.access','reports.export','customers.access','customers.create','customers.edit','customers.deactivate','customers.export','services.access','services.create','services.edit','services.edit_price','services.deactivate','company.access','company.edit','company.certificate','fiscal.series','fiscal.tax','nero.use','support.assistant']::text[]);--> statement-breakpoint
ALTER TABLE "user_invitations" ADD CONSTRAINT "user_invitations_permissions_chk" CHECK ("user_invitations"."permissions" <@ ARRAY['sales.access','sales.create','sales.edit','sales.delete','sales.change_price','sales.nfse_issue','sales.nfse_cancel','sales.nfse_edit','sales.attachments_view','finance.access','finance.receive','finance.reverse','finance.edit_dates','finance.manual_create','finance.manual_settle','finance.manual_reverse','crm.access','crm.create','crm.edit','crm.archive','crm.assign','agenda.access','agenda.manage','agenda.settings','proposals.access','proposals.manage','proposals.change_price','proposals.convert','proposals.settings','forms.access','forms.create','forms.edit','forms.delete','reports.access','reports.export','customers.access','customers.create','customers.edit','customers.deactivate','customers.export','services.access','services.create','services.edit','services.edit_price','services.deactivate','company.access','company.edit','company.certificate','fiscal.series','fiscal.tax','nero.use','support.assistant']::text[]);