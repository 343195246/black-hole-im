BEGIN;

SET LOCAL search_path TO im, pg_catalog;

ALTER TABLE message_attachments
    ADD COLUMN storage_revision integer,
    ADD COLUMN storage_kind text GENERATED ALWAYS AS ('minio'::text) STORED,
    ADD CONSTRAINT attachment_storage_revision
        FOREIGN KEY (app_id, storage_kind, storage_revision) REFERENCES service_config_revisions (app_id, kind, revision);

CREATE FUNCTION preserve_attachment_storage() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF NEW.storage_revision IS DISTINCT FROM OLD.storage_revision THEN
        RAISE EXCEPTION 'Attachment storage revision is immutable' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
END;
$$;
CREATE TRIGGER preserve_attachment_storage
    BEFORE UPDATE ON message_attachments
    FOR EACH ROW EXECUTE FUNCTION preserve_attachment_storage();

COMMIT;
