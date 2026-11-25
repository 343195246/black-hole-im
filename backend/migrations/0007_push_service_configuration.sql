BEGIN;

ALTER TABLE im.service_config_revisions
    DROP CONSTRAINT service_config_revisions_kind_check,
    ADD CONSTRAINT service_config_revisions_kind_check
        CHECK (kind IN ('sms', 'smtp', 'minio', 'apns', 'fcm'));

COMMIT;
