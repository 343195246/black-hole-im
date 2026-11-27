BEGIN;

CREATE TABLE im.calls (
  app_id text NOT NULL,
  id text NOT NULL,
  conversation_id text NOT NULL,
  creator_id text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('DIRECT', 'GROUP')),
  media_mode text NOT NULL CHECK (media_mode IN ('AUDIO', 'VIDEO')),
  state text NOT NULL CHECK (state IN ('RINGING', 'PREPARING', 'CONNECTING', 'ACTIVE', 'ENDED')),
  version bigint NOT NULL DEFAULT 0,
  generation integer NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  deadline_at timestamptz,
  connected_at timestamptz,
  ended_at timestamptz,
  end_reason text,
  PRIMARY KEY (app_id, id),
  FOREIGN KEY (app_id, conversation_id) REFERENCES im.conversations(app_id, id),
  FOREIGN KEY (app_id, creator_id) REFERENCES im.users(app_id, id)
);

CREATE UNIQUE INDEX calls_active_conversation ON im.calls(app_id, conversation_id) WHERE state <> 'ENDED';
CREATE INDEX calls_history ON im.calls(app_id, id) WHERE state = 'ENDED';

CREATE TABLE im.call_participants (
  app_id text NOT NULL,
  call_id text NOT NULL,
  user_id text NOT NULL,
  identity text NOT NULL,
  session_id text,
  device_id text,
  status text NOT NULL CHECK (status IN ('INVITED', 'JOINING', 'CONNECTED', 'RECONNECTING', 'LEFT')),
  deadline_at timestamptz,
  joined_at timestamptz,
  evicted boolean NOT NULL DEFAULT false,
  PRIMARY KEY (app_id, call_id, user_id),
  UNIQUE (app_id, identity),
  FOREIGN KEY (app_id, call_id) REFERENCES im.calls(app_id, id) ON DELETE CASCADE,
  FOREIGN KEY (app_id, user_id) REFERENCES im.users(app_id, id)
);

CREATE UNIQUE INDEX calls_busy_user ON im.call_participants(app_id, user_id) WHERE status <> 'LEFT';

CREATE TABLE im.call_media_rooms (
  app_id text NOT NULL,
  call_id text NOT NULL,
  generation integer NOT NULL,
  name text NOT NULL,
  status text NOT NULL CHECK (status IN ('PENDING', 'READY', 'RETIRE', 'DELETED')),
  checked_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (app_id, call_id, generation),
  UNIQUE (name),
  FOREIGN KEY (app_id, call_id) REFERENCES im.calls(app_id, id) ON DELETE CASCADE
);

CREATE TABLE im.call_requests (
  app_id text NOT NULL,
  device_id text NOT NULL,
  request_id text NOT NULL,
  call_id text NOT NULL,
  fingerprint text NOT NULL,
  PRIMARY KEY (app_id, device_id, request_id),
  FOREIGN KEY (app_id, call_id) REFERENCES im.calls(app_id, id) ON DELETE CASCADE
);

COMMIT;
