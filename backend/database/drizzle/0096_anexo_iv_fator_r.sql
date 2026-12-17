-- Anexo IV e Fator R (Spec §6). Aditiva, sem backfill. Número 0096 porque 0094 e 0095 estão reservados à RLS 06 (journal idx 94).
ALTER TABLE "companies" ADD COLUMN "fator_r_annex" varchar(3);--> statement-breakpoint
ALTER TABLE "nfse_tax_profile_revisions" ADD COLUMN "simples_total_tax_percent" numeric(5, 2);--> statement-breakpoint
ALTER TABLE "sale_items" ADD COLUMN "inss_rate_percent_override" numeric(7, 4);--> statement-breakpoint
ALTER TABLE "sale_items" ADD COLUMN "inss_materials_amount" numeric(15, 2) DEFAULT '0' NOT NULL;--> statement-breakpoint
ALTER TABLE "sale_items" ADD COLUMN "inss_equipment_amount" numeric(15, 2) DEFAULT '0' NOT NULL;--> statement-breakpoint
ALTER TABLE "sale_items" ADD COLUMN "inss_hospital_cleaning" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "sale_items" ADD COLUMN "inss_contract_itemized" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "companies" ADD CONSTRAINT "companies_fator_r_annex_chk" CHECK ("companies"."fator_r_annex" IS NULL OR "companies"."fator_r_annex" IN ('III', 'V'));--> statement-breakpoint
ALTER TABLE "nfse_tax_profile_revisions" ADD CONSTRAINT "nfse_tax_profile_revisions_simples_total_tax_chk" CHECK ("nfse_tax_profile_revisions"."simples_total_tax_percent" IS NULL OR ("nfse_tax_profile_revisions"."simples_total_tax_percent" > 0 AND "nfse_tax_profile_revisions"."simples_total_tax_percent" <= 33));--> statement-breakpoint
ALTER TABLE "sale_items" ADD CONSTRAINT "sale_items_inss_rate_chk" CHECK ("sale_items"."inss_rate_percent_override" IS NULL OR "sale_items"."inss_rate_percent_override" BETWEEN 0 AND 11);--> statement-breakpoint
ALTER TABLE "sale_items" ADD CONSTRAINT "sale_items_inss_deductions_chk" CHECK ("sale_items"."inss_materials_amount" >= 0 AND "sale_items"."inss_equipment_amount" >= 0 AND "sale_items"."inss_materials_amount" + "sale_items"."inss_equipment_amount" <= "sale_items"."total_amount");