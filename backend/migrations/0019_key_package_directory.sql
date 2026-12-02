BEGIN;

ALTER TABLE im.key_bundle_claims ADD COLUMN package_kind text, ADD COLUMN target_devices text[];
ALTER TABLE im.key_packages
  ADD COLUMN device_signature bytea,
  ADD COLUMN expires_at timestamptz;
CREATE UNIQUE INDEX key_package_claim_per_recipient
  ON im.key_packages(app_id,claimed_by_device_id,claim_id,device_id,kind)
  WHERE claim_id IS NOT NULL;

COMMIT;
