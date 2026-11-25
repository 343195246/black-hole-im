BEGIN;

SET LOCAL search_path TO im, pg_catalog;

CREATE TABLE groups (
    app_id text NOT NULL REFERENCES applications,
    id text NOT NULL,
    name text NOT NULL,
    description text NOT NULL DEFAULT '',
    membership_version bigint NOT NULL DEFAULT 0 CHECK (membership_version >= 0),
    target_membership_version bigint NOT NULL DEFAULT 1,
    group_epoch bigint NOT NULL DEFAULT 0 CHECK (group_epoch >= 0),
    crypto_state text NOT NULL DEFAULT 'REKEY_PENDING' CHECK (crypto_state IN ('REKEY_PENDING', 'READY')),
    PRIMARY KEY (app_id, id),
    CHECK ((crypto_state = 'READY' AND target_membership_version = membership_version AND group_epoch > 0)
        OR (crypto_state = 'REKEY_PENDING' AND target_membership_version > membership_version))
);

CREATE TABLE group_members (
    app_id text NOT NULL,
    group_id text NOT NULL,
    user_id text NOT NULL,
    role text NOT NULL CHECK (role IN ('OWNER', 'ADMIN', 'MEMBER')),
    state text NOT NULL CHECK (state IN ('JOIN_PENDING', 'ACTIVE', 'LEFT')),
    reservation_expires_at timestamptz,
    PRIMARY KEY (app_id, group_id, user_id),
    FOREIGN KEY (app_id, group_id) REFERENCES groups,
    FOREIGN KEY (app_id, user_id) REFERENCES users,
    CHECK ((state = 'JOIN_PENDING') = (reservation_expires_at IS NOT NULL)),
    CHECK (role <> 'OWNER' OR state = 'ACTIVE')
);
CREATE UNIQUE INDEX one_active_group_owner ON group_members (app_id, group_id) WHERE role = 'OWNER';
CREATE INDEX group_members_by_user ON group_members (app_id, user_id, state);

CREATE TABLE group_invites (
    app_id text NOT NULL,
    id text NOT NULL,
    group_id text NOT NULL,
    inviter_id text NOT NULL,
    invitee_id text NOT NULL,
    state text NOT NULL CHECK (state IN ('PENDING', 'ACCEPTED', 'REJECTED', 'CANCELED', 'EXPIRED')),
    expires_at timestamptz NOT NULL,
    PRIMARY KEY (app_id, id),
    FOREIGN KEY (app_id, group_id) REFERENCES groups,
    FOREIGN KEY (app_id, inviter_id) REFERENCES users,
    FOREIGN KEY (app_id, invitee_id) REFERENCES users,
    CHECK (inviter_id <> invitee_id)
);
CREATE UNIQUE INDEX one_pending_group_invite ON group_invites (app_id, group_id, invitee_id) WHERE state = 'PENDING';
CREATE INDEX group_invites_by_recipient ON group_invites (app_id, invitee_id, id);

CREATE TABLE conversations (
    app_id text NOT NULL REFERENCES applications,
    id text NOT NULL,
    kind text NOT NULL CHECK (kind IN ('DIRECT', 'GROUP')),
    encryption_mode text NOT NULL DEFAULT 'E2EE' CHECK (encryption_mode = 'E2EE'),
    user_low_id text,
    user_high_id text,
    group_id text,
    last_seq bigint NOT NULL DEFAULT 0 CHECK (last_seq >= 0),
    device_set_version bigint NOT NULL DEFAULT 0 CHECK (device_set_version >= 0),
    PRIMARY KEY (app_id, id),
    UNIQUE (app_id, user_low_id, user_high_id),
    UNIQUE (app_id, group_id),
    FOREIGN KEY (app_id, user_low_id) REFERENCES users,
    FOREIGN KEY (app_id, user_high_id) REFERENCES users,
    FOREIGN KEY (app_id, group_id) REFERENCES groups,
    CHECK ((kind = 'DIRECT' AND user_low_id IS NOT NULL AND user_high_id IS NOT NULL AND user_low_id < user_high_id AND group_id IS NULL)
        OR (kind = 'GROUP' AND group_id IS NOT NULL AND user_low_id IS NULL AND user_high_id IS NULL))
);

CREATE TABLE conversation_members (
    app_id text NOT NULL,
    membership_id bigint GENERATED ALWAYS AS IDENTITY,
    conversation_id text NOT NULL,
    user_id text NOT NULL,
    from_seq bigint NOT NULL CHECK (from_seq > 0),
    to_seq bigint,
    PRIMARY KEY (app_id, membership_id),
    FOREIGN KEY (app_id, conversation_id) REFERENCES conversations,
    FOREIGN KEY (app_id, user_id) REFERENCES users,
    CHECK (to_seq IS NULL OR to_seq >= from_seq)
);
CREATE UNIQUE INDEX one_open_membership ON conversation_members
    (app_id, conversation_id, user_id) WHERE to_seq IS NULL;
CREATE INDEX conversation_members_by_user ON conversation_members
    (app_id, user_id, conversation_id) WHERE to_seq IS NULL;

CREATE TABLE conversation_user_state (
    app_id text NOT NULL,
    conversation_id text NOT NULL,
    user_id text NOT NULL,
    read_through_seq bigint NOT NULL DEFAULT 0 CHECK (read_through_seq >= 0),
    pinned boolean NOT NULL DEFAULT false,
    muted boolean NOT NULL DEFAULT false,
    PRIMARY KEY (app_id, conversation_id, user_id),
    FOREIGN KEY (app_id, conversation_id) REFERENCES conversations,
    FOREIGN KEY (app_id, user_id) REFERENCES users
);

CREATE TABLE messages (
    app_id text NOT NULL,
    id text NOT NULL,
    conversation_id text NOT NULL,
    seq bigint NOT NULL CHECK (seq > 0),
    sender_user_id text NOT NULL,
    sender_device_id text NOT NULL,
    client_message_id uuid NOT NULL,
    request_fingerprint bytea NOT NULL CHECK (octet_length(request_fingerprint) = 32),
    protocol_version integer NOT NULL CHECK (protocol_version > 0),
    device_set_version bigint CHECK (device_set_version >= 0),
    membership_version bigint CHECK (membership_version >= 0),
    group_epoch bigint CHECK (group_epoch > 0),
    group_ciphertext bytea,
    committed_at timestamptz NOT NULL DEFAULT now(),
    recalled_at timestamptz,
    PRIMARY KEY (app_id, id),
    UNIQUE (app_id, id, conversation_id, sender_device_id),
    UNIQUE (app_id, conversation_id, seq),
    UNIQUE (app_id, sender_device_id, client_message_id),
    FOREIGN KEY (app_id, conversation_id) REFERENCES conversations,
    FOREIGN KEY (app_id, sender_device_id, sender_user_id) REFERENCES user_devices (app_id, id, user_id),
    CHECK ((device_set_version IS NOT NULL AND membership_version IS NULL AND group_epoch IS NULL AND group_ciphertext IS NULL)
        OR (device_set_version IS NULL AND membership_version IS NOT NULL AND group_epoch IS NOT NULL
        AND ((group_ciphertext IS NOT NULL AND octet_length(group_ciphertext) > 0) OR recalled_at IS NOT NULL)))
);

CREATE TABLE message_envelopes (
    app_id text NOT NULL,
    message_id text NOT NULL,
    recipient_device_id text NOT NULL,
    ciphertext bytea NOT NULL CHECK (octet_length(ciphertext) > 0),
    PRIMARY KEY (app_id, message_id, recipient_device_id),
    FOREIGN KEY (app_id, message_id) REFERENCES messages ON DELETE CASCADE,
    FOREIGN KEY (app_id, recipient_device_id) REFERENCES user_devices
);

CREATE TABLE message_receipts (
    app_id text NOT NULL,
    message_id text NOT NULL,
    device_id text NOT NULL,
    delivered_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (app_id, message_id, device_id),
    FOREIGN KEY (app_id, message_id) REFERENCES messages ON DELETE CASCADE,
    FOREIGN KEY (app_id, device_id) REFERENCES user_devices
);

CREATE TABLE message_view_deletions (
    app_id text NOT NULL,
    message_id text NOT NULL,
    user_id text NOT NULL,
    deleted_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (app_id, message_id, user_id),
    FOREIGN KEY (app_id, message_id) REFERENCES messages ON DELETE CASCADE,
    FOREIGN KEY (app_id, user_id) REFERENCES users
);

CREATE TABLE message_attachments (
    app_id text NOT NULL,
    id text NOT NULL,
    conversation_id text NOT NULL,
    uploader_device_id text NOT NULL,
    message_id text,
    object_key text NOT NULL UNIQUE,
    ciphertext_size bigint NOT NULL CHECK (ciphertext_size BETWEEN 1 AND 101000000),
    ciphertext_sha256 bytea NOT NULL CHECK (octet_length(ciphertext_sha256) = 32),
    state text NOT NULL CHECK (state IN ('UPLOADING', 'READY', 'EXPIRED')),
    expires_at timestamptz NOT NULL,
    PRIMARY KEY (app_id, id),
    FOREIGN KEY (app_id, conversation_id) REFERENCES conversations,
    FOREIGN KEY (app_id, uploader_device_id) REFERENCES user_devices,
    FOREIGN KEY (app_id, message_id, conversation_id, uploader_device_id)
        REFERENCES messages (app_id, id, conversation_id, sender_device_id),
    CHECK (message_id IS NULL OR state = 'READY')
);
CREATE INDEX attachments_to_reap ON message_attachments (expires_at, app_id, id) WHERE message_id IS NULL;

COMMIT;
