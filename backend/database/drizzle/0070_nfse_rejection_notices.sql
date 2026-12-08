ALTER TABLE "nfse_document_events" ADD COLUMN "notice_closed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "nfse_emission_requests" ADD COLUMN "notice_closed_at" timestamp with time zone;--> statement-breakpoint
CREATE INDEX "nfse_document_events_open_notice_idx" ON "nfse_document_events" USING btree ("created_by_user_id") WHERE "nfse_document_events"."notice_closed_at" IS NULL;--> statement-breakpoint
CREATE INDEX "nfse_emissions_open_notice_idx" ON "nfse_emission_requests" USING btree ("created_by_user_id") WHERE "nfse_emission_requests"."notice_closed_at" IS NULL;
--> statement-breakpoint
UPDATE "nfse_emission_requests" r SET "notice_closed_at" = now()
 WHERE EXISTS (SELECT 1 FROM "nfse_dps" d WHERE d."emission_id" = r."id")
   AND NOT EXISTS (SELECT 1 FROM "nfse_dps" d WHERE d."emission_id" = r."id" AND d."status" NOT IN ('AUTHORIZED','REJECTED'));
--> statement-breakpoint
UPDATE "nfse_document_events" SET "notice_closed_at" = now() WHERE "status" IN ('REGISTERED','REJECTED');
