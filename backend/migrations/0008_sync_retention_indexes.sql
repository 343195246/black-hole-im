BEGIN;

SET LOCAL search_path TO im, pg_catalog;

CREATE INDEX sync_stream_items_by_event ON sync_stream_items (app_id, event_id, user_id);
CREATE INDEX message_events_by_age ON message_events (app_id, occurred_at, event_id);
CREATE INDEX sync_snapshots_by_expiry ON sync_snapshots (app_id, expires_at, id);

COMMIT;
