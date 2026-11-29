CREATE TABLE "sale_order_codes" (
	"company_id" uuid NOT NULL,
	"order_code" char(5) NOT NULL,
	"sale_id" uuid NOT NULL,
	"source_proposal_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"discarded_at" timestamp with time zone,
	"discarded_by_user_id" uuid,
	CONSTRAINT "sale_order_codes_pk" PRIMARY KEY("company_id","order_code"),
	CONSTRAINT "sale_order_codes_code_chk" CHECK ("sale_order_codes"."order_code" ~ '^[0-9]{5}$'),
	CONSTRAINT "sale_order_codes_discard_chk" CHECK (("sale_order_codes"."discarded_at" IS NULL) = ("sale_order_codes"."discarded_by_user_id" IS NULL))
);
--> statement-breakpoint
INSERT INTO "sale_order_codes" ("company_id", "order_code", "sale_id", "source_proposal_id", "created_at")
SELECT "company_id", "order_code", "id", "source_proposal_id", "created_at" FROM "sales";--> statement-breakpoint
ALTER TABLE "crm_activities" DROP CONSTRAINT "crm_activities_kind_chk";--> statement-breakpoint
DROP INDEX "sales_source_proposal_uq";--> statement-breakpoint
ALTER TABLE "sale_order_codes" ADD CONSTRAINT "sale_order_codes_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sale_order_codes" ADD CONSTRAINT "sale_order_codes_discarded_by_fk" FOREIGN KEY ("company_id","discarded_by_user_id") REFERENCES "public"."company_users"("company_id","user_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sales" ADD CONSTRAINT "sales_order_code_registry_fk" FOREIGN KEY ("company_id","order_code") REFERENCES "public"."sale_order_codes"("company_id","order_code") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "sales_source_proposal_uq" ON "sales" USING btree ("company_id","source_proposal_id") WHERE "sales"."source_proposal_id" IS NOT NULL AND "sales"."status" <> 'CANCELED';--> statement-breakpoint
ALTER TABLE "crm_activities" ADD CONSTRAINT "crm_activities_kind_chk" CHECK ("crm_activities"."kind" IN ('CONTACT_CREATED','ENTRY_RECEIVED','OPPORTUNITY_CREATED','CONTACT_UPDATED','ASSIGNED','STAGE_CHANGED','STATUS_CHANGED','NOTE_ADDED','CUSTOMER_LINKED','ARCHIVED','RESTORED','MEETING_CREATED','MEETING_UPDATED','MEETING_RESCHEDULED','MEETING_STATUS_CHANGED','PROPOSAL_CREATED','PROPOSAL_UPDATED','PROPOSAL_SENT','PROPOSAL_ACCEPTED','PROPOSAL_DECLINED','PROPOSAL_CONVERTED','PROPOSAL_DELETED','PROPOSAL_SALE_DRAFT_CREATED','PROPOSAL_SALE_DRAFT_DISCARDED','PROPOSAL_SALE_CONFIRMED','PROPOSAL_CONVERSION_REVERTED'));--> statement-breakpoint
-- Mantém a imutabilidade do documento emitido e a exclusão lógica da migração 0050.
CREATE OR REPLACE FUNCTION crm_proposal_freeze_header() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.deleted_at IS NOT NULL THEN
    RAISE EXCEPTION 'Deleted proposal is immutable' USING ERRCODE = '23514';
  END IF;
  IF OLD.status <> 'DRAFT' AND
    (to_jsonb(NEW) - ARRAY['status','version','updated_at','accepted_at','declined_at','decline_reason','converted_at','deleted_at','deleted_by_user_id']) IS DISTINCT FROM
    (to_jsonb(OLD) - ARRAY['status','version','updated_at','accepted_at','declined_at','decline_reason','converted_at','deleted_at','deleted_by_user_id']) THEN
    RAISE EXCEPTION 'Issued proposal document is immutable' USING ERRCODE = '23514';
  END IF;
  IF NEW.status <> OLD.status AND NOT (
    (OLD.status = 'DRAFT' AND NEW.status = 'SENT')
    OR (OLD.status = 'SENT' AND NEW.status IN ('ACCEPTED','DECLINED'))
    OR (OLD.status = 'ACCEPTED' AND NEW.status = 'CONVERTED')
    OR (OLD.status = 'CONVERTED' AND NEW.status = 'ACCEPTED')
  ) THEN
    RAISE EXCEPTION 'Invalid proposal transition' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
