BEGIN;

ALTER TABLE im.users
  ADD COLUMN bio text NOT NULL DEFAULT '',
  ADD COLUMN avatar_png text;

COMMIT;
