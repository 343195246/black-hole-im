BEGIN;

SET LOCAL search_path TO im, pg_catalog;

ALTER TABLE conversations
    DROP CONSTRAINT conversations_encryption_mode_check,
    DROP CONSTRAINT conversations_app_id_user_low_id_user_high_id_key,
    ADD CONSTRAINT conversation_supported_mode CHECK (
        encryption_mode = 'E2EE' OR (kind = 'DIRECT' AND encryption_mode = 'CLOUD')
    ),
    ADD UNIQUE (app_id, user_low_id, user_high_id, encryption_mode),
    ADD UNIQUE (app_id, id, encryption_mode);

ALTER TABLE messages
    ADD COLUMN encryption_mode text NOT NULL DEFAULT 'E2EE',
    ADD COLUMN cloud_content bytea,
    DROP CONSTRAINT messages_check,
    ADD FOREIGN KEY (app_id, conversation_id, encryption_mode)
        REFERENCES conversations (app_id, id, encryption_mode),
    ADD CONSTRAINT message_content_shape CHECK (
        (encryption_mode = 'CLOUD' AND device_set_version IS NULL AND membership_version IS NULL
            AND group_epoch IS NULL AND group_ciphertext IS NULL AND
            ((recalled_at IS NULL AND cloud_content IS NOT NULL AND octet_length(cloud_content) >= 29)
                OR (recalled_at IS NOT NULL AND cloud_content IS NULL)))
        OR (encryption_mode = 'E2EE' AND cloud_content IS NULL AND (
            (device_set_version IS NOT NULL AND membership_version IS NULL AND group_epoch IS NULL AND group_ciphertext IS NULL)
            OR (device_set_version IS NULL AND membership_version IS NOT NULL AND group_epoch IS NOT NULL
                AND ((group_ciphertext IS NOT NULL AND octet_length(group_ciphertext) > 0) OR recalled_at IS NOT NULL))
        ))
    );

CREATE FUNCTION preserve_conversation_mode() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF NEW.encryption_mode IS DISTINCT FROM OLD.encryption_mode THEN
        RAISE EXCEPTION 'Conversation mode is immutable' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
END;
$$;
CREATE TRIGGER preserve_conversation_mode
    BEFORE UPDATE OF encryption_mode ON conversations
    FOR EACH ROW EXECUTE FUNCTION preserve_conversation_mode();

COMMIT;
