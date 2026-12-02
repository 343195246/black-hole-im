BEGIN;

ALTER TABLE im.users
  ADD COLUMN account_enabled boolean NOT NULL DEFAULT true,
  ADD COLUMN can_create_groups boolean NOT NULL DEFAULT true,
  ADD COLUMN can_create_channels boolean NOT NULL DEFAULT true;

ALTER TABLE im.applications
  ADD COLUMN calls_allowed boolean NOT NULL DEFAULT true;

COMMIT;
