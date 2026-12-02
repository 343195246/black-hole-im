BEGIN;

ALTER TABLE im.groups ADD COLUMN publishing_paused boolean NOT NULL DEFAULT false;

-- A node administrator can provision an MLS channel before its owner enrolls a device.
ALTER TABLE im.conversations DROP CONSTRAINT conversations_check1,
  ADD CONSTRAINT conversations_crypto_mode_check CHECK (
    (crypto_protocol IS NULL AND mls_creator IS NULL AND
      (encryption_mode='CLOUD' OR encryption_mode='E2EE' AND kind<>'CHANNEL'))
    OR (crypto_protocol IS NOT NULL AND encryption_mode='E2EE' AND (mls_creator IS NOT NULL OR kind='CHANNEL'))
  );

COMMIT;
