ALTER TABLE "nfse_tax_profile_revisions" DROP CONSTRAINT "nfse_tax_revisions_rates_chk";--> statement-breakpoint
ALTER TABLE "companies" ADD COLUMN "simples_total_tax_percent" numeric(4, 2);--> statement-breakpoint
ALTER TABLE "nfse_tax_profile_revisions" DROP COLUMN "pis_rate_percent";--> statement-breakpoint
ALTER TABLE "nfse_tax_profile_revisions" DROP COLUMN "cofins_rate_percent";--> statement-breakpoint
ALTER TABLE "nfse_tax_profile_revisions" DROP COLUMN "csll_rate_percent";--> statement-breakpoint
ALTER TABLE "nfse_tax_profile_revisions" DROP COLUMN "ir_rate_percent";--> statement-breakpoint
-- Limite = SIMPLES_TOTAL_TAX_MAX (backend/src/fiscal/simples-regime.ts).
ALTER TABLE "companies" ADD CONSTRAINT "companies_simples_total_tax_chk" CHECK ("companies"."simples_total_tax_percent" IS NULL OR ("companies"."simples_total_tax_percent" > 0 AND "companies"."simples_total_tax_percent" <= 33));--> statement-breakpoint
-- Vendas: PIS, COFINS, CSLL e IR saem do snapshot tributário dos itens (Spec Alíquota D25).
-- Sem isso, itens antigos e novos da mesma regra formariam grupos (notas) diferentes.
UPDATE "sale_items"
  SET "tax_snapshot" = "tax_snapshot" - 'pisRatePercent' - 'cofinsRatePercent' - 'csllRatePercent' - 'irRatePercent'
  WHERE "tax_snapshot" IS NOT NULL
    AND ("tax_snapshot" - 'pisRatePercent' - 'cofinsRatePercent' - 'csllRatePercent' - 'irRatePercent') <> "tax_snapshot";--> statement-breakpoint
ALTER TABLE "nfse_tax_profile_revisions" ADD CONSTRAINT "nfse_tax_revisions_inss_chk" CHECK ("nfse_tax_profile_revisions"."inss_rate_percent" IS NULL OR "nfse_tax_profile_revisions"."inss_rate_percent" BETWEEN 0 AND 100);