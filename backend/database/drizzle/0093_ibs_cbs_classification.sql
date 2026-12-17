ALTER TABLE "sale_items" ADD COLUMN "operation_indicator_code_snapshot" varchar(6);--> statement-breakpoint
ALTER TABLE "sale_items" ADD COLUMN "ibs_cbs_class_code_snapshot" varchar(6);--> statement-breakpoint
ALTER TABLE "services" ADD COLUMN "operation_indicator_code" varchar(6);--> statement-breakpoint
ALTER TABLE "services" ADD COLUMN "ibs_cbs_class_code" varchar(6);--> statement-breakpoint
ALTER TABLE "services" ADD COLUMN "ibs_cbs_source" varchar(8);--> statement-breakpoint
ALTER TABLE "sale_items" ADD CONSTRAINT "sale_items_operation_indicator_code_snapshot_chk" CHECK ("sale_items"."operation_indicator_code_snapshot" IS NULL OR "sale_items"."operation_indicator_code_snapshot" ~ '^[0-9]{6}$');--> statement-breakpoint
ALTER TABLE "sale_items" ADD CONSTRAINT "sale_items_ibs_cbs_class_code_snapshot_chk" CHECK ("sale_items"."ibs_cbs_class_code_snapshot" IS NULL OR "sale_items"."ibs_cbs_class_code_snapshot" ~ '^[0-9]{6}$');--> statement-breakpoint
ALTER TABLE "sale_items" ADD CONSTRAINT "sale_items_ibs_cbs_pair_chk" CHECK (("sale_items"."operation_indicator_code_snapshot" IS NULL) = ("sale_items"."ibs_cbs_class_code_snapshot" IS NULL));--> statement-breakpoint
ALTER TABLE "services" ADD CONSTRAINT "services_operation_indicator_code_chk" CHECK ("services"."operation_indicator_code" IS NULL OR "services"."operation_indicator_code" ~ '^[0-9]{6}$');--> statement-breakpoint
ALTER TABLE "services" ADD CONSTRAINT "services_ibs_cbs_class_code_chk" CHECK ("services"."ibs_cbs_class_code" IS NULL OR "services"."ibs_cbs_class_code" ~ '^[0-9]{6}$');--> statement-breakpoint
ALTER TABLE "services" ADD CONSTRAINT "services_ibs_cbs_source_chk" CHECK ("services"."ibs_cbs_source" IS NULL OR "services"."ibs_cbs_source" IN ('AUTO', 'MANUAL'));--> statement-breakpoint
ALTER TABLE "services" ADD CONSTRAINT "services_ibs_cbs_pair_chk" CHECK (("services"."operation_indicator_code" IS NULL AND "services"."ibs_cbs_class_code" IS NULL AND "services"."ibs_cbs_source" IS NULL)
      OR ("services"."operation_indicator_code" IS NOT NULL AND "services"."ibs_cbs_class_code" IS NOT NULL AND "services"."ibs_cbs_source" IS NOT NULL));