BEGIN;

SET LOCAL search_path TO im, pg_catalog;

CREATE TABLE attachment_backup_holds (
    app_id text NOT NULL,
    attachment_id text NOT NULL,
    backup_id text NOT NULL CHECK (btrim(backup_id) <> ''),
    PRIMARY KEY (app_id, attachment_id, backup_id),
    FOREIGN KEY (app_id, attachment_id) REFERENCES message_attachments (app_id, id)
);

CREATE FUNCTION hold_verified_attachment_for_backup() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, im AS $$
BEGIN
    PERFORM 1 FROM message_attachments
        WHERE app_id = NEW.app_id AND id = NEW.attachment_id AND state = 'READY'
        FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Only verified attachments can be held for backup' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
END;
$$;
CREATE TRIGGER hold_verified_attachment_for_backup
    BEFORE INSERT OR UPDATE ON attachment_backup_holds
    FOR EACH ROW EXECUTE FUNCTION hold_verified_attachment_for_backup();

COMMIT;
