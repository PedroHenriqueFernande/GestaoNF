ALTER TABLE "whatsapp_inbox_events" ADD COLUMN "media_conversation_id" uuid;--> statement-breakpoint
ALTER TABLE "whatsapp_inbox_events" ADD COLUMN "media_ordinal" integer;--> statement-breakpoint
-- Preserva o apelido que já foi publicado, inclusive lacunas deixadas pela retenção.
-- Não se pode usar row_number(): a posição de uma mensagem sobrevivente pode ter mudado.
-- Origens sem marcador sobrevivente continuam sem apelido recuperável.
WITH published AS (
  SELECT DISTINCT ON (message.inbox_event_id)
    message.inbox_event_id, message.conversation_id,
    substring(message.content FROM '^\[Arquivo ([1-9][0-9]*) recebido: ')::integer AS ordinal
  FROM nero_messages message
  JOIN nero_conversations conversation ON conversation.id = message.conversation_id
  JOIN whatsapp_links link ON link.id = conversation.link_id
  JOIN whatsapp_inbox_events event ON event.id = message.inbox_event_id
    AND event.connection_id = link.connection_id AND event.sender_id = link.sender_id
  WHERE message.source = 'MEDIA' AND message.role = 'USER'
    AND event.message_type IN ('image', 'document')
    AND message.content ~ '^\[Arquivo [1-9][0-9]* recebido: '
  ORDER BY message.inbox_event_id, message.seq
)
UPDATE whatsapp_inbox_events event
SET media_conversation_id = published.conversation_id, media_ordinal = published.ordinal
FROM published WHERE event.id = published.inbox_event_id;--> statement-breakpoint
ALTER TABLE "whatsapp_inbox_events" ADD CONSTRAINT "whatsapp_inbox_events_media_conversation_fk" FOREIGN KEY ("media_conversation_id") REFERENCES "public"."nero_conversations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
-- Preserva também números legados ambíguos. A resolução exige uma única origem;
-- o registro de mídia nova usa max(media_ordinal) + 1 sob o lock do remetente.
CREATE INDEX "whatsapp_inbox_events_media_ordinal_idx" ON "whatsapp_inbox_events" USING btree ("media_conversation_id","media_ordinal") WHERE "whatsapp_inbox_events"."media_conversation_id" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "whatsapp_inbox_events" ADD CONSTRAINT "whatsapp_inbox_events_media_ordinal_chk" CHECK (
      ("whatsapp_inbox_events"."media_conversation_id" IS NULL AND "whatsapp_inbox_events"."media_ordinal" IS NULL)
      OR ("whatsapp_inbox_events"."media_conversation_id" IS NOT NULL AND "whatsapp_inbox_events"."media_ordinal" IS NOT NULL AND "whatsapp_inbox_events"."media_ordinal" > 0)
    );
