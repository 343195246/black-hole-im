BEGIN;

SET LOCAL search_path TO im, pg_catalog;

CREATE TABLE admin_subjects (
    id text PRIMARY KEY,
    issuer text NOT NULL,
    subject text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    disabled_at timestamptz,
    UNIQUE (issuer, subject)
);

CREATE TABLE admin_grants (
    app_id text NOT NULL REFERENCES applications,
    subject_id text NOT NULL REFERENCES admin_subjects,
    permission text NOT NULL CHECK (permission IN ('REPORT_READ', 'REPORT_EVIDENCE_READ', 'REPORT_RESOLVE')),
    granted_at timestamptz NOT NULL DEFAULT now(),
    revoked_at timestamptz,
    PRIMARY KEY (app_id, subject_id, permission),
    CHECK (revoked_at IS NULL OR revoked_at >= granted_at)
);
CREATE INDEX admin_grants_by_subject ON admin_grants (subject_id, app_id) WHERE revoked_at IS NULL;

CREATE TABLE admin_sessions (
    id text PRIMARY KEY,
    subject_id text NOT NULL REFERENCES admin_subjects,
    session_digest bytea NOT NULL UNIQUE CHECK (octet_length(session_digest) = 32),
    created_at timestamptz NOT NULL DEFAULT now(),
    last_activity_at timestamptz NOT NULL DEFAULT now(),
    expires_at timestamptz NOT NULL,
    revoked_at timestamptz,
    CHECK (expires_at > created_at),
    CHECK (last_activity_at >= created_at)
);
CREATE INDEX admin_sessions_by_subject ON admin_sessions (subject_id) WHERE revoked_at IS NULL;

ALTER TABLE auth_sessions ADD CONSTRAINT auth_sessions_id_device_unique UNIQUE (app_id, id, device_id);

CREATE TABLE device_push_registrations (
    app_id text NOT NULL,
    device_id text NOT NULL,
    version bigint NOT NULL CHECK (version > 0),
    auth_session_id text NOT NULL,
    platform text NOT NULL CHECK (platform IN ('ANDROID', 'IOS')),
    provider text NOT NULL CHECK (provider ~ '^[A-Z][A-Z0-9_]{1,31}$'),
    provider_environment text NOT NULL,
    token_digest bytea NOT NULL CHECK (octet_length(token_digest) = 32),
    token_ciphertext bytea,
    registered_at timestamptz NOT NULL DEFAULT now(),
    disabled_at timestamptz,
    PRIMARY KEY (app_id, device_id, version),
    FOREIGN KEY (app_id, device_id) REFERENCES user_devices,
    FOREIGN KEY (app_id, auth_session_id, device_id) REFERENCES auth_sessions (app_id, id, device_id),
    CHECK ((platform = 'IOS') = (provider = 'APNS')),
    CHECK (disabled_at IS NOT NULL OR (token_ciphertext IS NOT NULL AND octet_length(token_ciphertext) > 0))
);
CREATE UNIQUE INDEX one_active_push_registration
    ON device_push_registrations (app_id, device_id) WHERE disabled_at IS NULL;
CREATE UNIQUE INDEX one_active_push_token_owner
    ON device_push_registrations (app_id, provider, provider_environment, token_digest) WHERE disabled_at IS NULL;

CREATE TABLE notification_deliveries (
    app_id text NOT NULL,
    event_id text NOT NULL,
    device_id text NOT NULL,
    registration_version bigint NOT NULL,
    status text NOT NULL DEFAULT 'PENDING'
        CHECK (status IN ('PENDING', 'ACCEPTED', 'SKIPPED', 'FAILED')),
    attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
    next_attempt_at timestamptz NOT NULL DEFAULT now(),
    expires_at timestamptz NOT NULL,
    leased_until timestamptz,
    PRIMARY KEY (app_id, event_id, device_id, registration_version),
    FOREIGN KEY (app_id, event_id) REFERENCES message_events,
    FOREIGN KEY (app_id, device_id, registration_version) REFERENCES device_push_registrations
);
CREATE INDEX notification_deliveries_ready ON notification_deliveries (next_attempt_at, app_id, event_id)
    WHERE status = 'PENDING';

COMMIT;
