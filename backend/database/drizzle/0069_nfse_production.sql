-- D11: a venda deixou de se vincular a série; o dado era derivado e nunca foi usado na emissão. Sem reversão.
UPDATE "sales" SET "fiscal_series_id" = NULL WHERE "fiscal_series_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "nfse_document_events_company_pending_idx" ON "nfse_document_events" USING btree ("company_id") WHERE "nfse_document_events"."status" IN ('PENDING','READY','SENDING','UNKNOWN');--> statement-breakpoint
CREATE INDEX "nfse_dps_company_pending_idx" ON "nfse_dps" USING btree ("company_id") WHERE "nfse_dps"."status" IN ('RESERVED','READY','SENDING','UNKNOWN');