BEGIN;

ALTER TABLE im.applications ADD COLUMN runtime_kind text
  CHECK (runtime_kind IN ('FIXTURE', 'SELF_HOSTED'));
-- Every instance from the previous release ran with fixture authentication.
UPDATE im.applications SET runtime_kind='FIXTURE';

CREATE INDEX registration_sms_budget ON im.auth_verification_requests(app_id, created_at)
  WHERE purpose='REGISTER_PHONE';

COMMIT;
