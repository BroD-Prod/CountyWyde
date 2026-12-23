// Admin sign-in hardening:
//  - accounts get an authenticator-app (TOTP) secret, stored encrypted, plus
//    the last time step used so a code can't be replayed;
//  - 2FA challenges and sessions record how the second factor was done
//    ('email' or 'totp'), so admin tools can insist on the app;
//  - admin_known_ips remembers where each admin has signed in from, to alert
//    the other admins about sign-ins from somewhere new;
//  - admin_audit_log becomes append-only at the database level: UPDATE,
//    DELETE and TRUNCATE are refused. The one exception is the automatic
//    "admin_account_id -> NULL" update when an admin's account is deleted
//    (ON DELETE SET NULL); the copied admin_username keeps the history.
//    The database owner can still drop the trigger, so ship the log off-site
//    too if you need protection against someone holding owner credentials.
module.exports = {
  version: "008_admin_totp_and_audit_lock",
  name: "admin authenticator app, known admin IPs, append-only audit log",
  up: async (db) => {
    await db.query(`
      ALTER TABLE accounts
        ADD COLUMN IF NOT EXISTS totp_secret_enc TEXT,
        ADD COLUMN IF NOT EXISTS totp_enabled_at BIGINT,
        ADD COLUMN IF NOT EXISTS totp_last_step BIGINT,
        ADD COLUMN IF NOT EXISTS totp_pending_secret_enc TEXT,
        ADD COLUMN IF NOT EXISTS totp_pending_created_at BIGINT;
    `);

    await db.query(`
      ALTER TABLE account_2fa_challenges
        ADD COLUMN IF NOT EXISTS method TEXT NOT NULL DEFAULT 'email';
    `);

    await db.query(`
      ALTER TABLE sessions
        ADD COLUMN IF NOT EXISTS mfa_method TEXT;
    `);

    await db.query(`
      CREATE TABLE IF NOT EXISTS admin_known_ips (
        account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
        ip TEXT NOT NULL,
        first_seen_at BIGINT NOT NULL,
        last_seen_at BIGINT NOT NULL,
        PRIMARY KEY (account_id, ip)
      );
    `);

    await db.query(`
      CREATE OR REPLACE FUNCTION admin_audit_log_append_only() RETURNS trigger AS $$
      BEGIN
        IF TG_OP = 'UPDATE' THEN
          IF NEW.admin_account_id IS NULL
             AND OLD.admin_account_id IS NOT NULL
             AND NEW.id = OLD.id
             AND NEW.admin_username IS NOT DISTINCT FROM OLD.admin_username
             AND NEW.via IS NOT DISTINCT FROM OLD.via
             AND NEW.action IS NOT DISTINCT FROM OLD.action
             AND NEW.target IS NOT DISTINCT FROM OLD.target
             AND NEW.details IS NOT DISTINCT FROM OLD.details
             AND NEW.ip IS NOT DISTINCT FROM OLD.ip
             AND NEW.created_at IS NOT DISTINCT FROM OLD.created_at THEN
            RETURN NEW;
          END IF;
        END IF;
        RAISE EXCEPTION 'admin_audit_log is append-only (% refused)', TG_OP
          USING ERRCODE = 'insufficient_privilege';
      END;
      $$ LANGUAGE plpgsql;
    `);

    await db.query(`DROP TRIGGER IF EXISTS admin_audit_log_no_change ON admin_audit_log;`);
    await db.query(`
      CREATE TRIGGER admin_audit_log_no_change
        BEFORE UPDATE OR DELETE ON admin_audit_log
        FOR EACH ROW EXECUTE FUNCTION admin_audit_log_append_only();
    `);
    await db.query(`DROP TRIGGER IF EXISTS admin_audit_log_no_truncate ON admin_audit_log;`);
    await db.query(`
      CREATE TRIGGER admin_audit_log_no_truncate
        BEFORE TRUNCATE ON admin_audit_log
        FOR EACH STATEMENT EXECUTE FUNCTION admin_audit_log_append_only();
    `);
  },
};
