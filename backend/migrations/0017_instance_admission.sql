BEGIN;

ALTER TABLE im.applications
  ADD COLUMN instance_id uuid NOT NULL DEFAULT gen_random_uuid() UNIQUE,
  ADD COLUMN access_mode text NOT NULL DEFAULT 'PUBLIC'
    CHECK (access_mode IN ('PUBLIC', 'INVITE'));

CREATE TABLE im.registration_invites (
  app_id text NOT NULL REFERENCES im.applications,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  digest bytea NOT NULL CHECK (octet_length(digest) = 32),
  remaining integer NOT NULL CHECK (remaining >= 0),
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  PRIMARY KEY (app_id, id),
  UNIQUE (app_id, digest)
);

ALTER TABLE im.auth_verification_requests
  ADD COLUMN invite_id uuid,
  ADD FOREIGN KEY (app_id, invite_id) REFERENCES im.registration_invites(app_id, id);

COMMIT;
