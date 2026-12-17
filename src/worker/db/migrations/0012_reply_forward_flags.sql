-- Track per-message and per-thread replied / forwarded status, plus link forwarded drafts to source messages.
ALTER TABLE messages ADD COLUMN is_replied INTEGER NOT NULL DEFAULT 0;
ALTER TABLE messages ADD COLUMN is_forwarded INTEGER NOT NULL DEFAULT 0;
ALTER TABLE messages ADD COLUMN forwarded_message_id INTEGER;

ALTER TABLE threads ADD COLUMN has_replied INTEGER NOT NULL DEFAULT 0;
ALTER TABLE threads ADD COLUMN has_forwarded INTEGER NOT NULL DEFAULT 0;

-- Backfill from existing synced IMAP flags (\Answered, $Forwarded).
UPDATE messages
   SET is_replied = 1
 WHERE id IN (
   SELECT message_id FROM imap_messages WHERE lower(flags) LIKE '%\answered%'
 );

UPDATE messages
   SET is_forwarded = 1
 WHERE id IN (
   SELECT message_id FROM imap_messages WHERE lower(flags) LIKE '%$forwarded%' OR lower(flags) LIKE '%"forwarded"%'
 );

-- Backfill from existing sent replies in OpenInbox.
UPDATE messages
   SET is_replied = 1
 WHERE direction = 'in'
   AND message_id IS NOT NULL
   AND EXISTS (
     SELECT 1 FROM messages r
      WHERE r.mailbox_id = messages.mailbox_id
        AND r.direction = 'out'
        AND r.status IN ('sent', 'delivered')
        AND r.in_reply_to = messages.message_id
   );

-- Roll up replied and forwarded flags to threads.
UPDATE threads
   SET has_replied = 1
 WHERE EXISTS (
   SELECT 1 FROM messages m
    WHERE m.thread_id = threads.id AND m.is_replied = 1
 )
 OR (
   EXISTS (SELECT 1 FROM messages m WHERE m.thread_id = threads.id AND m.direction = 'in')
   AND EXISTS (SELECT 1 FROM messages m WHERE m.thread_id = threads.id AND m.direction = 'out' AND m.status IN ('sent', 'delivered'))
 );

UPDATE threads
   SET has_forwarded = 1
 WHERE EXISTS (
   SELECT 1 FROM messages m
    WHERE m.thread_id = threads.id AND m.is_forwarded = 1
 );
