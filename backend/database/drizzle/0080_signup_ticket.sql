-- C-E5.1: pendências são efêmeras (15 min); as anteriores ao comprovante não podem mais ser confirmadas.
DELETE FROM "signup_requests";--> statement-breakpoint
ALTER TABLE "signup_requests" ADD COLUMN "ticket_hash" char(64) NOT NULL;