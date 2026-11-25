BEGIN;

SET LOCAL search_path TO im, pg_catalog;

CREATE TABLE sync_streams (
    app_id text NOT NULL,
    user_id text NOT NULL,
    last_position bigint NOT NULL DEFAULT 0,
    min_resume_position bigint NOT NULL DEFAULT 0,
    PRIMARY KEY (app_id, user_id),
    FOREIGN KEY (app_id, user_id) REFERENCES users,
    CHECK (min_resume_position >= 0 AND last_position >= min_resume_position)
);

CREATE TABLE message_events (
    app_id text NOT NULL REFERENCES applications,
    event_id text NOT NULL,
    event_type text NOT NULL,
    target_id text NOT NULL,
    occurred_at timestamptz NOT NULL DEFAULT now(),
    metadata jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(metadata) = 'object'),
    PRIMARY KEY (app_id, event_id)
);

CREATE TABLE sync_stream_items (
    app_id text NOT NULL,
    user_id text NOT NULL,
    position bigint NOT NULL CHECK (position > 0),
    event_id text NOT NULL,
    PRIMARY KEY (app_id, user_id, position),
    UNIQUE (app_id, user_id, event_id),
    FOREIGN KEY (app_id, user_id) REFERENCES sync_streams,
    FOREIGN KEY (app_id, event_id) REFERENCES message_events
);

CREATE TABLE outbox_events (
    app_id text NOT NULL,
    event_id text NOT NULL,
    attempt_count integer NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
    next_attempt_at timestamptz NOT NULL DEFAULT now(),
    leased_until timestamptz,
    completed_at timestamptz,
    PRIMARY KEY (app_id, event_id),
    FOREIGN KEY (app_id, event_id) REFERENCES message_events
);
CREATE INDEX outbox_ready ON outbox_events (next_attempt_at, app_id, event_id) WHERE completed_at IS NULL;

CREATE TABLE sync_snapshots (
    app_id text NOT NULL,
    id text NOT NULL,
    device_id text NOT NULL,
    user_id text NOT NULL,
    watermark bigint NOT NULL CHECK (watermark >= 0),
    expires_at timestamptz NOT NULL,
    PRIMARY KEY (app_id, id),
    FOREIGN KEY (app_id, device_id, user_id) REFERENCES user_devices (app_id, id, user_id)
);

CREATE TABLE sync_snapshot_items (
    app_id text NOT NULL,
    snapshot_id text NOT NULL,
    ordinal bigint NOT NULL CHECK (ordinal > 0),
    item jsonb NOT NULL CHECK (jsonb_typeof(item) = 'object'),
    PRIMARY KEY (app_id, snapshot_id, ordinal),
    FOREIGN KEY (app_id, snapshot_id) REFERENCES sync_snapshots ON DELETE CASCADE
);

CREATE TABLE device_public_keys (
    app_id text NOT NULL,
    device_id text NOT NULL,
    protocol_version integer NOT NULL CHECK (protocol_version > 0),
    public_identity bytea NOT NULL CHECK (octet_length(public_identity) > 0),
    fingerprint text NOT NULL,
    PRIMARY KEY (app_id, device_id, protocol_version),
    FOREIGN KEY (app_id, device_id) REFERENCES user_devices
);

CREATE TABLE key_bundle_claims (
    app_id text NOT NULL,
    requester_device_id text NOT NULL,
    claim_id uuid NOT NULL,
    conversation_id text NOT NULL,
    device_set_version bigint NOT NULL CHECK (device_set_version >= 0),
    expires_at timestamptz NOT NULL,
    PRIMARY KEY (app_id, requester_device_id, claim_id),
    FOREIGN KEY (app_id, requester_device_id) REFERENCES user_devices,
    FOREIGN KEY (app_id, conversation_id) REFERENCES conversations
);

CREATE TABLE key_packages (
    app_id text NOT NULL,
    device_id text NOT NULL,
    id text NOT NULL,
    protocol_version integer NOT NULL,
    kind text NOT NULL,
    public_payload bytea NOT NULL CHECK (octet_length(public_payload) > 0),
    is_single_use boolean NOT NULL,
    claimed_by_device_id text,
    claim_id uuid,
    PRIMARY KEY (app_id, device_id, id),
    FOREIGN KEY (app_id, device_id, protocol_version) REFERENCES device_public_keys,
    FOREIGN KEY (app_id, claimed_by_device_id, claim_id) REFERENCES key_bundle_claims,
    CHECK ((claimed_by_device_id IS NULL) = (claim_id IS NULL)),
    CHECK (is_single_use OR claim_id IS NULL)
);
CREATE INDEX unused_key_packages ON key_packages (app_id, device_id, protocol_version, kind, id)
    WHERE claim_id IS NULL;

CREATE TABLE group_key_updates (
    app_id text NOT NULL,
    group_id text NOT NULL,
    group_epoch bigint NOT NULL CHECK (group_epoch > 0),
    membership_version bigint NOT NULL CHECK (membership_version > 0),
    submitter_device_id text NOT NULL,
    commit_id uuid NOT NULL,
    request_fingerprint bytea NOT NULL CHECK (octet_length(request_fingerprint) = 32),
    protocol_version integer NOT NULL CHECK (protocol_version > 0),
    commit_payload bytea NOT NULL CHECK (octet_length(commit_payload) > 0),
    PRIMARY KEY (app_id, group_id, group_epoch),
    UNIQUE (app_id, group_id, commit_id),
    FOREIGN KEY (app_id, group_id) REFERENCES groups,
    FOREIGN KEY (app_id, submitter_device_id) REFERENCES user_devices
);

CREATE TABLE group_key_welcomes (
    app_id text NOT NULL,
    group_id text NOT NULL,
    group_epoch bigint NOT NULL,
    recipient_device_id text NOT NULL,
    welcome_payload bytea NOT NULL CHECK (octet_length(welcome_payload) > 0),
    PRIMARY KEY (app_id, group_id, group_epoch, recipient_device_id),
    FOREIGN KEY (app_id, group_id, group_epoch) REFERENCES group_key_updates,
    FOREIGN KEY (app_id, recipient_device_id) REFERENCES user_devices
);

CREATE TABLE reports (
    app_id text NOT NULL,
    id text NOT NULL,
    reporter_id text NOT NULL,
    target_type text NOT NULL CHECK (target_type IN ('USER', 'GROUP', 'MESSAGE')),
    target_id text NOT NULL,
    reason text NOT NULL,
    status text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'IN_REVIEW', 'RESOLVED', 'REJECTED')),
    resolution_note text,
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (app_id, id),
    FOREIGN KEY (app_id, reporter_id) REFERENCES users
);
CREATE INDEX reports_by_status ON reports (app_id, status, updated_at, id);

CREATE TABLE report_evidence (
    app_id text NOT NULL,
    report_id text NOT NULL,
    evidence_ciphertext bytea NOT NULL,
    consented_at timestamptz NOT NULL,
    PRIMARY KEY (app_id, report_id),
    FOREIGN KEY (app_id, report_id) REFERENCES reports ON DELETE CASCADE
);

CREATE TABLE audit_logs (
    app_id text NOT NULL REFERENCES applications,
    id bigint GENERATED ALWAYS AS IDENTITY,
    actor_subject text NOT NULL,
    action text NOT NULL,
    target_id text NOT NULL,
    result text NOT NULL,
    occurred_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (app_id, id)
);

COMMIT;
