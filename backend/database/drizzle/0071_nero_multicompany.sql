-- Reversao (manual, nao executada; so se nenhuma conversa ACTIVE estiver sem empresa e nenhuma conversa tiver duas pendentes):
-- DROP INDEX "assistant_actions_conversation_company_pending_uq";
-- CREATE UNIQUE INDEX "assistant_actions_conversation_pending_uq" ON "assistant_actions" ("conversation_id") WHERE "status" = 'AWAITING_CONFIRMATION' AND "conversation_id" IS NOT NULL;
-- ALTER TABLE "nero_conversations" DROP CONSTRAINT "nero_conversations_company_scope_chk";
-- ALTER TABLE "nero_conversations" DROP COLUMN "company_scope";
-- ALTER TABLE "nero_conversations" ADD CONSTRAINT "nero_conversations_company_chk" CHECK ("status" <> 'ACTIVE' OR ("company_id" IS NOT NULL AND "company_link_id" IS NOT NULL));
-- assistant_runs.company_id continua anulavel (voltar a NOT NULL exigiria apagar execucoes).
ALTER TABLE "nero_conversations" DROP CONSTRAINT "nero_conversations_company_chk";--> statement-breakpoint
DROP INDEX "assistant_actions_conversation_pending_uq";--> statement-breakpoint
ALTER TABLE "assistant_runs" ALTER COLUMN "company_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "nero_conversations" ADD COLUMN "company_scope" jsonb;--> statement-breakpoint
CREATE UNIQUE INDEX "assistant_actions_conversation_company_pending_uq" ON "assistant_actions" USING btree ("conversation_id","company_id") WHERE "assistant_actions"."status" = 'AWAITING_CONFIRMATION' AND "assistant_actions"."conversation_id" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "nero_conversations" ADD CONSTRAINT "nero_conversations_company_scope_chk" CHECK ("nero_conversations"."company_scope" IS NULL OR jsonb_typeof("nero_conversations"."company_scope") = 'array');