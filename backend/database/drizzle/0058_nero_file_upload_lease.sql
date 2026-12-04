ALTER TABLE "stored_files" ADD COLUMN "put_lease_token" uuid;--> statement-breakpoint
ALTER TABLE "stored_files" ADD COLUMN "put_lease_until" timestamp with time zone;