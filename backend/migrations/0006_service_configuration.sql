BEGIN;

CREATE TABLE im.service_config_revisions (
    app_id text NOT NULL REFERENCES im.applications,
    kind text NOT NULL CHECK (kind IN ('sms', 'smtp', 'minio')),
    revision integer NOT NULL CHECK (revision > 0),
    settings jsonb NOT NULL,
    credential bytea,
    saved_at timestamptz NOT NULL DEFAULT now(),
    tested_at timestamptz,
    test_passed boolean,
    enabled_at timestamptz,
    active boolean NOT NULL DEFAULT false,
    PRIMARY KEY (app_id, kind, revision),
    CHECK ((tested_at IS NULL) = (test_passed IS NULL)),
    CHECK (NOT active OR (enabled_at IS NOT NULL AND test_passed IS TRUE))
);
CREATE UNIQUE INDEX one_active_service_config
    ON im.service_config_revisions (app_id, kind) WHERE active;

COMMIT;
