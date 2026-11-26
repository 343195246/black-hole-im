BEGIN;
SET LOCAL search_path TO im, pg_catalog;
ALTER TABLE groups ADD COLUMN join_approval boolean NOT NULL DEFAULT false, ADD COLUMN avatar_png text;
CREATE TABLE room_join_requests (
    app_id text NOT NULL,
    group_id text NOT NULL,
    user_id text NOT NULL,
    requested_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (app_id, group_id, user_id),
    FOREIGN KEY (app_id, group_id) REFERENCES groups,
    FOREIGN KEY (app_id, user_id) REFERENCES users
);
CREATE TABLE room_topics (
    app_id text NOT NULL,
    id text NOT NULL,
    group_id text NOT NULL,
    name text NOT NULL,
    PRIMARY KEY (app_id, id),
    UNIQUE (app_id, group_id, name),
    FOREIGN KEY (app_id, group_id) REFERENCES groups
);
ALTER TABLE messages ADD COLUMN topic_id text,
    ADD FOREIGN KEY (app_id, topic_id) REFERENCES room_topics;
CREATE INDEX messages_by_topic ON messages(app_id, conversation_id, topic_id, seq DESC) WHERE topic_id IS NOT NULL;
CREATE INDEX messages_by_reply ON messages(app_id, conversation_id, reply_message_id, seq DESC) WHERE reply_message_id IS NOT NULL;
COMMIT;
