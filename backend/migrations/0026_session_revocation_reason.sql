BEGIN;

ALTER TABLE im.auth_sessions ADD COLUMN revocation_reason text
  CHECK (revocation_reason IS NULL OR (revocation_reason='ACCOUNT_DISABLED' AND revoked_at IS NOT NULL));

-- Earlier node management versions revoked sessions and wrote the audit record in the same transaction.
UPDATE im.auth_sessions s SET revocation_reason='ACCOUNT_DISABLED'
FROM im.user_devices d
WHERE d.app_id=s.app_id AND d.id=s.device_id AND s.revoked_at IS NOT NULL AND s.expires_at>now()
  AND EXISTS (SELECT 1 FROM im.audit_logs a
    WHERE a.app_id=s.app_id AND a.target_id=d.user_id AND a.occurred_at=s.revoked_at
      AND a.action IN ('ACCOUNT_PERMISSIONS_UPDATED','TEST_ACCOUNT_ARCHIVED') AND a.result='SUCCESS');

COMMIT;
