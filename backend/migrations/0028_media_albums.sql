BEGIN;

ALTER TABLE im.groups
  ADD COLUMN media_allow_download boolean NOT NULL DEFAULT true,
  ADD COLUMN media_share_targets text[] NOT NULL DEFAULT ARRAY['DIRECT','GROUP','CHANNEL']::text[]
    CHECK (media_share_targets <@ ARRAY['DIRECT','GROUP','CHANNEL']::text[]);

ALTER TABLE im.message_attachments ADD COLUMN position smallint;
ALTER TABLE im.messages ADD COLUMN media_source_groups text[] NOT NULL DEFAULT '{}';

-- A forward has its own recipient-visible ID, but the immutable ciphertext is stored once.
CREATE TABLE im.media_forwards (
  app_id text NOT NULL,
  id text NOT NULL,
  source_message_id text NOT NULL,
  source_attachment_id text NOT NULL,
  stored_attachment_id text NOT NULL,
  conversation_id text NOT NULL,
  uploader_device_id text NOT NULL,
  client_message_id uuid NOT NULL,
  position smallint NOT NULL CHECK (position BETWEEN 1 AND 9),
  message_id text,
  expires_at timestamptz NOT NULL DEFAULT now() + interval '24 hours',
  PRIMARY KEY (app_id,id),
  UNIQUE (app_id,uploader_device_id,client_message_id,position),
  FOREIGN KEY (app_id,source_message_id) REFERENCES im.messages,
  FOREIGN KEY (app_id,stored_attachment_id) REFERENCES im.message_attachments,
  FOREIGN KEY (app_id,conversation_id) REFERENCES im.conversations,
  FOREIGN KEY (app_id,uploader_device_id) REFERENCES im.user_devices,
  FOREIGN KEY (app_id,message_id,conversation_id,uploader_device_id)
    REFERENCES im.messages (app_id,id,conversation_id,sender_device_id)
);
CREATE INDEX media_forwards_message ON im.media_forwards (app_id,message_id) WHERE message_id IS NOT NULL;
CREATE INDEX media_forwards_expiry ON im.media_forwards (expires_at) WHERE message_id IS NULL;
CREATE INDEX IF NOT EXISTS attachments_by_message ON im.message_attachments (app_id,message_id) WHERE message_id IS NOT NULL;

CREATE VIEW im.bound_media AS
  SELECT app_id,id,message_id,id AS stored_attachment_id,position FROM im.message_attachments WHERE message_id IS NOT NULL
  UNION ALL
  SELECT app_id,id,message_id,stored_attachment_id,position FROM im.media_forwards WHERE message_id IS NOT NULL;

COMMIT;
