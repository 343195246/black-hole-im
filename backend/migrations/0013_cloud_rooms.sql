BEGIN;
SET LOCAL search_path TO im, pg_catalog;

ALTER TABLE conversations DROP CONSTRAINT conversations_kind_check,
    DROP CONSTRAINT conversations_check,
    DROP CONSTRAINT conversation_supported_mode,
    ADD CHECK (kind IN ('DIRECT', 'GROUP', 'CHANNEL')),
    ADD CHECK ((kind = 'DIRECT' AND user_low_id < user_high_id AND user_low_id IS NOT NULL AND user_high_id IS NOT NULL AND group_id IS NULL)
        OR (kind IN ('GROUP', 'CHANNEL') AND group_id IS NOT NULL AND user_low_id IS NULL AND user_high_id IS NULL)),
    ADD CHECK (encryption_mode IN ('CLOUD', 'E2EE') AND (kind <> 'CHANNEL' OR encryption_mode = 'CLOUD'));

ALTER TABLE groups DROP CONSTRAINT groups_crypto_state_check, DROP CONSTRAINT groups_check,
    ADD CHECK ((crypto_state='CLOUD' AND group_epoch=0 AND membership_version=target_membership_version)
      OR (crypto_state='READY' AND membership_version=target_membership_version AND group_epoch>0)
      OR (crypto_state='REKEY_PENDING' AND target_membership_version>membership_version)),
    ADD COLUMN full_history boolean NOT NULL DEFAULT false,
    ADD COLUMN public_name text,
    ADD COLUMN pinned_message_id text,
    ADD COLUMN discussion_group_id text,
    ADD COLUMN members_can_send boolean NOT NULL DEFAULT true,
    ADD COLUMN slow_seconds integer NOT NULL DEFAULT 0 CHECK (slow_seconds BETWEEN 0 AND 3600),
    ADD FOREIGN KEY (app_id, discussion_group_id) REFERENCES groups,
    ADD FOREIGN KEY (app_id, pinned_message_id) REFERENCES messages;
CREATE UNIQUE INDEX unique_public_group_name ON groups(app_id, public_name) WHERE public_name IS NOT NULL;

CREATE TABLE room_links (
    app_id text NOT NULL,
    token_hash bytea NOT NULL,
    group_id text NOT NULL,
    expires_at timestamptz NOT NULL,
    PRIMARY KEY (app_id, token_hash),
    FOREIGN KEY (app_id, group_id) REFERENCES groups
);
CREATE INDEX room_links_by_group ON room_links(app_id, group_id);

ALTER TABLE messages ADD COLUMN edited_at timestamptz,
    ADD COLUMN reply_message_id text,
    ADD FOREIGN KEY (app_id, reply_message_id) REFERENCES messages;
COMMIT;
