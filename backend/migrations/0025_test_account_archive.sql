BEGIN;

ALTER TABLE im.users
  ADD COLUMN test_archived_at timestamptz,
  ADD CONSTRAINT archived_test_account_disabled
    CHECK (test_archived_at IS NULL OR NOT account_enabled);

COMMIT;
