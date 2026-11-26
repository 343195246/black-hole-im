BEGIN;

SET LOCAL search_path TO im, pg_catalog;

CREATE TABLE admin_login_flows (
    digest bytea PRIMARY KEY CHECK (octet_length(digest) = 32),
    state text NOT NULL,
    nonce text NOT NULL,
    verifier text NOT NULL,
    expires_at timestamptz NOT NULL
);
CREATE INDEX admin_login_flows_by_expiry ON admin_login_flows (expires_at);

CREATE FUNCTION im.set_admin_grant(p_issuer text, p_subject text, p_app text, p_permission text, p_grant boolean)
RETURNS void LANGUAGE plpgsql SET search_path = pg_catalog, im AS $$
DECLARE
    admin_id text;
BEGIN
    IF p_issuer IS NULL OR p_issuer NOT LIKE 'https://%' OR coalesce(p_subject, '') = ''
        OR p_grant IS NULL OR p_permission IS NULL
        OR p_permission NOT IN ('REPORT_READ', 'REPORT_EVIDENCE_READ', 'REPORT_RESOLVE') THEN
        RAISE EXCEPTION 'Invalid administrator identity or permission';
    END IF;
    IF p_grant THEN
        INSERT INTO admin_subjects(id, issuer, subject)
            VALUES ('op_' || replace(gen_random_uuid()::text, '-', ''), p_issuer, p_subject)
            ON CONFLICT (issuer, subject) DO NOTHING;
    END IF;
    SELECT id INTO STRICT admin_id FROM admin_subjects
        WHERE issuer = p_issuer AND subject = p_subject AND (disabled_at IS NULL OR NOT p_grant)
        FOR UPDATE;
    IF p_grant THEN
        INSERT INTO admin_grants(app_id, subject_id, permission) VALUES (p_app, admin_id, p_permission)
            ON CONFLICT (app_id, subject_id, permission) DO UPDATE
            SET granted_at = now(), revoked_at = NULL WHERE admin_grants.revoked_at IS NOT NULL;
    ELSE
        UPDATE admin_grants SET revoked_at = greatest(now(), granted_at)
            WHERE app_id = p_app AND subject_id = admin_id AND permission = p_permission AND revoked_at IS NULL;
    END IF;
    INSERT INTO audit_logs(app_id, actor_subject, action, target_id, result)
        VALUES (p_app, 'db:' || session_user, CASE WHEN p_grant THEN 'ADMIN_GRANT' ELSE 'ADMIN_REVOKE' END,
            admin_id || ':' || p_permission, 'SUCCESS');
END;
$$;

CREATE FUNCTION im.disable_admin_subject(p_issuer text, p_subject text)
RETURNS void LANGUAGE plpgsql SET search_path = pg_catalog, im AS $$
DECLARE
    admin_id text;
BEGIN
    UPDATE admin_subjects SET disabled_at = coalesce(disabled_at, now())
        WHERE issuer = p_issuer AND subject = p_subject RETURNING id INTO STRICT admin_id;
    UPDATE admin_sessions SET revoked_at = now() WHERE subject_id = admin_id AND revoked_at IS NULL;
    INSERT INTO audit_logs(app_id, actor_subject, action, target_id, result)
        SELECT DISTINCT app_id, 'db:' || session_user, 'ADMIN_DISABLE', admin_id, 'SUCCESS'
        FROM admin_grants WHERE subject_id = admin_id;
END;
$$;

REVOKE EXECUTE ON FUNCTION im.set_admin_grant(text, text, text, text, boolean) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION im.disable_admin_subject(text, text) FROM PUBLIC;

COMMIT;
