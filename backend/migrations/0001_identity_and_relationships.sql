BEGIN;

CREATE SCHEMA im;
SET LOCAL search_path TO im, pg_catalog;

CREATE TABLE applications (
    id text PRIMARY KEY,
    name text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE users (
    app_id text NOT NULL REFERENCES applications,
    id text NOT NULL,
    username text NOT NULL,
    username_normalized text NOT NULL,
    email_normalized text NOT NULL,
    password_hash text NOT NULL,
    display_name text NOT NULL DEFAULT '',
    avatar_url text,
    identity_initialized_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (app_id, id),
    UNIQUE (app_id, username_normalized),
    UNIQUE (app_id, email_normalized)
);

CREATE TABLE email_verifications (
    app_id text NOT NULL REFERENCES applications,
    id text NOT NULL,
    email_normalized text NOT NULL,
    code_digest bytea NOT NULL,
    attempt_count integer NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
    expires_at timestamptz NOT NULL,
    consumed_at timestamptz,
    PRIMARY KEY (app_id, id)
);

CREATE TABLE user_devices (
    app_id text NOT NULL,
    id text NOT NULL,
    user_id text NOT NULL,
    name text NOT NULL,
    status text NOT NULL CHECK (status IN ('PENDING_VERIFICATION', 'ACTIVE', 'REVOKED')),
    last_seen_at timestamptz,
    revoked_at timestamptz,
    PRIMARY KEY (app_id, id),
    UNIQUE (app_id, id, user_id),
    FOREIGN KEY (app_id, user_id) REFERENCES users,
    CHECK ((status = 'REVOKED') = (revoked_at IS NOT NULL))
);
CREATE INDEX user_devices_by_owner ON user_devices (app_id, user_id, status, id);

CREATE TABLE device_auth_challenges (
    app_id text NOT NULL REFERENCES applications,
    id text NOT NULL,
    device_hint text,
    purpose text NOT NULL CHECK (purpose IN ('LOGIN', 'REFRESH', 'REGISTER_DEVICE', 'APPROVE_DEVICE')),
    nonce_digest bytea NOT NULL,
    expires_at timestamptz NOT NULL,
    consumed_at timestamptz,
    PRIMARY KEY (app_id, id)
);

CREATE TABLE device_verifications (
    app_id text NOT NULL,
    id text NOT NULL,
    device_id text NOT NULL,
    fingerprint text NOT NULL,
    public_identity bytea NOT NULL,
    expires_at timestamptz NOT NULL,
    approved_at timestamptz,
    approved_by_device_id text,
    PRIMARY KEY (app_id, id),
    FOREIGN KEY (app_id, device_id) REFERENCES user_devices,
    FOREIGN KEY (app_id, approved_by_device_id) REFERENCES user_devices,
    CHECK (octet_length(public_identity) > 0)
);
CREATE INDEX device_verifications_by_device ON device_verifications (app_id, device_id, expires_at);

CREATE TABLE auth_sessions (
    app_id text NOT NULL,
    id text NOT NULL,
    device_id text NOT NULL,
    refresh_token_digest bytea NOT NULL,
    expires_at timestamptz NOT NULL,
    revoked_at timestamptz,
    PRIMARY KEY (app_id, id),
    UNIQUE (app_id, refresh_token_digest),
    FOREIGN KEY (app_id, device_id) REFERENCES user_devices
);
CREATE INDEX auth_sessions_by_device ON auth_sessions (app_id, device_id) WHERE revoked_at IS NULL;

CREATE TABLE friend_requests (
    app_id text NOT NULL,
    id text NOT NULL,
    sender_id text NOT NULL,
    target_user_id text NOT NULL,
    note text,
    state text NOT NULL CHECK (state IN ('PENDING', 'ACCEPTED', 'REJECTED', 'CANCELED', 'EXPIRED')),
    version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
    expires_at timestamptz NOT NULL,
    PRIMARY KEY (app_id, id),
    FOREIGN KEY (app_id, sender_id) REFERENCES users,
    FOREIGN KEY (app_id, target_user_id) REFERENCES users,
    CHECK (sender_id <> target_user_id)
);
CREATE UNIQUE INDEX one_pending_friend_request
    ON friend_requests (app_id, LEAST(sender_id, target_user_id), GREATEST(sender_id, target_user_id))
    WHERE state = 'PENDING';
CREATE INDEX friend_requests_inbound ON friend_requests (app_id, target_user_id, id);
CREATE INDEX friend_requests_outbound ON friend_requests (app_id, sender_id, id);

CREATE TABLE friendships (
    app_id text NOT NULL,
    user_low_id text NOT NULL,
    user_high_id text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (app_id, user_low_id, user_high_id),
    FOREIGN KEY (app_id, user_low_id) REFERENCES users,
    FOREIGN KEY (app_id, user_high_id) REFERENCES users,
    CHECK (user_low_id < user_high_id)
);
CREATE INDEX friendships_by_high ON friendships (app_id, user_high_id, user_low_id);

CREATE TABLE user_blocks (
    app_id text NOT NULL,
    actor_user_id text NOT NULL,
    target_user_id text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (app_id, actor_user_id, target_user_id),
    FOREIGN KEY (app_id, actor_user_id) REFERENCES users,
    FOREIGN KEY (app_id, target_user_id) REFERENCES users,
    CHECK (actor_user_id <> target_user_id)
);

COMMIT;
