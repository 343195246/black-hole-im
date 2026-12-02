BEGIN;

ALTER TABLE im.conversations
  ADD COLUMN crypto_protocol text CHECK (crypto_protocol='MLS_1'),
  ADD COLUMN mls_creator text,
  ADD COLUMN mls_position bigint NOT NULL DEFAULT 0,
  ADD FOREIGN KEY (app_id,mls_creator) REFERENCES im.user_devices(app_id,id),
  DROP CONSTRAINT conversations_check1,
  ADD CHECK ((crypto_protocol IS NULL AND mls_creator IS NULL AND
    (encryption_mode='CLOUD' OR encryption_mode='E2EE' AND kind<>'CHANNEL'))
    OR (crypto_protocol IS NOT NULL AND mls_creator IS NOT NULL AND encryption_mode='E2EE'));

ALTER TABLE im.group_members ADD COLUMN mls_from_position bigint NOT NULL DEFAULT 0;

CREATE TABLE im.mls_epochs (
  app_id text NOT NULL,
  conversation_id text NOT NULL,
  epoch integer NOT NULL CHECK (epoch>=0),
  roster_version text NOT NULL,
  roster jsonb NOT NULL,
  device_ids text[] NOT NULL,
  members_can_send boolean NOT NULL,
  PRIMARY KEY(app_id,conversation_id,epoch),
  FOREIGN KEY(app_id,conversation_id) REFERENCES im.conversations
);

CREATE TABLE im.mls_events (
  app_id text NOT NULL,
  conversation_id text NOT NULL,
  position bigint NOT NULL,
  epoch integer NOT NULL,
  request_id uuid NOT NULL,
  request_digest bytea NOT NULL,
  sender_user_id text NOT NULL,
  sender_device_id text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('COMMIT','MESSAGE')),
  commit_bytes bytea,
  signature bytea,
  welcome bytea,
  welcome_device_ids text[] NOT NULL DEFAULT '{}',
  message_id text,
  PRIMARY KEY(app_id,conversation_id,position),
  UNIQUE(app_id,conversation_id,sender_device_id,request_id),
  UNIQUE(app_id,message_id),
  FOREIGN KEY(app_id,conversation_id,epoch) REFERENCES im.mls_epochs,
  FOREIGN KEY(app_id,sender_device_id,sender_user_id) REFERENCES im.user_devices(app_id,id,user_id),
  FOREIGN KEY(app_id,message_id) REFERENCES im.messages,
  CHECK ((kind='COMMIT')=(commit_bytes IS NOT NULL)),
  CHECK ((kind='MESSAGE')=(message_id IS NOT NULL))
);

COMMIT;
