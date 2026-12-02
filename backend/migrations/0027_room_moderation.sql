BEGIN;

ALTER TABLE im.groups ADD COLUMN banned boolean NOT NULL DEFAULT false;

COMMIT;
