BEGIN;

-- A provisioned MLS group, like a channel, is bootstrapped by its owner's verified device.
ALTER TABLE im.conversations DROP CONSTRAINT conversations_crypto_mode_check,
  ADD CONSTRAINT conversations_crypto_mode_check CHECK (
    (crypto_protocol IS NULL AND mls_creator IS NULL AND
      (encryption_mode='CLOUD' OR encryption_mode='E2EE' AND kind<>'CHANNEL'))
    OR (crypto_protocol IS NOT NULL AND encryption_mode='E2EE' AND
      (mls_creator IS NOT NULL OR kind IN ('GROUP','CHANNEL')))
  );

COMMIT;
