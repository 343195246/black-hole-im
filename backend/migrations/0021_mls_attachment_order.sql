BEGIN;

-- Application messages authenticate attachment IDs in sender order.
ALTER TABLE im.mls_events ADD COLUMN attachment_ids text[] NOT NULL DEFAULT '{}';
UPDATE im.mls_events e SET attachment_ids = ARRAY(
  SELECT a.id FROM im.message_attachments a
  WHERE a.app_id=e.app_id AND a.message_id=e.message_id ORDER BY a.id
) WHERE e.kind='MESSAGE';

COMMIT;
