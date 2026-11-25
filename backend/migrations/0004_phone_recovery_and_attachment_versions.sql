BEGIN;

SET LOCAL search_path TO im, pg_catalog;

ALTER TABLE users RENAME COLUMN email_normalized TO legacy_email_normalized;
ALTER TABLE users ALTER COLUMN legacy_email_normalized DROP NOT NULL;
ALTER TABLE users ADD COLUMN phone_e164 text;
ALTER TABLE users ADD COLUMN phone_verified_at timestamptz;
ALTER TABLE users ADD COLUMN recovery_email_normalized text;
ALTER TABLE users ADD COLUMN recovery_email_verified_at timestamptz;
ALTER TABLE users ADD COLUMN identity_generation bigint NOT NULL DEFAULT 1 CHECK (identity_generation > 0);

-- Enforce phone registration for new writes while retaining historical draft data for explicit migration.
ALTER TABLE users ADD CONSTRAINT users_verified_phone_required
    CHECK (phone_e164 IS NOT NULL AND phone_e164 ~ '^[+][1-9][0-9]{1,14}$'
        AND phone_verified_at IS NOT NULL) NOT VALID;
ALTER TABLE users ADD CONSTRAINT users_verified_recovery_email
    CHECK ((recovery_email_normalized IS NULL) = (recovery_email_verified_at IS NULL));
CREATE UNIQUE INDEX users_phone_unique ON users (app_id, phone_e164) WHERE phone_e164 IS NOT NULL;

ALTER TABLE email_verifications RENAME TO legacy_registration_email_verifications;

CREATE TABLE auth_verification_requests (
    app_id text NOT NULL REFERENCES applications,
    id text NOT NULL,
    purpose text NOT NULL CHECK (purpose IN ('REGISTER_PHONE', 'BIND_RECOVERY_EMAIL', 'RESET_PASSWORD', 'RECOVER_ACCOUNT')),
    phone_e164 text,
    email_normalized text,
    user_id text,
    requester_device_id text,
    code_digest bytea NOT NULL CHECK (octet_length(code_digest) = 32),
    attempt_count integer NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
    created_at timestamptz NOT NULL DEFAULT now(),
    expires_at timestamptz NOT NULL,
    consumed_at timestamptz,
    PRIMARY KEY (app_id, id),
    FOREIGN KEY (app_id, user_id) REFERENCES users,
    FOREIGN KEY (app_id, requester_device_id, user_id) REFERENCES user_devices (app_id, id, user_id),
    CHECK (expires_at > created_at),
    CHECK (
        (purpose = 'REGISTER_PHONE' AND phone_e164 IS NOT NULL AND phone_e164 ~ '^[+][1-9][0-9]{1,14}$'
            AND email_normalized IS NULL AND user_id IS NULL AND requester_device_id IS NULL)
        OR (purpose = 'BIND_RECOVERY_EMAIL' AND phone_e164 IS NULL AND email_normalized IS NOT NULL
            AND user_id IS NOT NULL AND requester_device_id IS NOT NULL)
        OR (purpose IN ('RESET_PASSWORD', 'RECOVER_ACCOUNT') AND phone_e164 IS NULL AND email_normalized IS NOT NULL
            AND user_id IS NOT NULL AND requester_device_id IS NULL)
    )
);
CREATE INDEX auth_verifications_by_phone ON auth_verification_requests (app_id, phone_e164, created_at DESC)
    WHERE purpose = 'REGISTER_PHONE' AND consumed_at IS NULL;
CREATE INDEX auth_verifications_by_user ON auth_verification_requests (app_id, user_id, purpose, created_at DESC)
    WHERE user_id IS NOT NULL;

CREATE TABLE account_recovery_codes (
    app_id text NOT NULL,
    user_id text NOT NULL,
    id text NOT NULL,
    code_digest bytea NOT NULL CHECK (octet_length(code_digest) = 32),
    issued_at timestamptz NOT NULL DEFAULT now(),
    retired_at timestamptz,
    PRIMARY KEY (app_id, id),
    FOREIGN KEY (app_id, user_id) REFERENCES users
);
CREATE UNIQUE INDEX account_one_active_recovery_code ON account_recovery_codes (app_id, user_id)
    WHERE retired_at IS NULL;

ALTER TABLE device_auth_challenges DROP CONSTRAINT device_auth_challenges_purpose_check;
ALTER TABLE device_auth_challenges ADD CONSTRAINT device_auth_challenges_purpose_check
    CHECK (purpose IN ('LOGIN', 'REFRESH', 'REGISTER_DEVICE', 'APPROVE_DEVICE', 'MANAGE_RECOVERY', 'RECOVER_ACCOUNT'));

ALTER TABLE message_attachments ADD COLUMN object_version_id text;
ALTER TABLE message_attachments ADD CONSTRAINT ready_attachment_has_version
    CHECK (state <> 'READY' OR (object_version_id IS NOT NULL AND btrim(object_version_id) <> ''
        AND lower(btrim(object_version_id)) <> 'null')) NOT VALID;

CREATE FUNCTION preserve_ready_attachment_version() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF OLD.object_version_id IS NOT NULL AND (
        NEW.object_key IS DISTINCT FROM OLD.object_key
        OR NEW.object_version_id IS DISTINCT FROM OLD.object_version_id
        OR NEW.ciphertext_sha256 IS DISTINCT FROM OLD.ciphertext_sha256
        OR NEW.ciphertext_size IS DISTINCT FROM OLD.ciphertext_size
    ) THEN
        RAISE EXCEPTION 'A verified attachment version is immutable' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER preserve_ready_attachment_version
    BEFORE UPDATE ON message_attachments
    FOR EACH ROW EXECUTE FUNCTION preserve_ready_attachment_version();

COMMIT;
