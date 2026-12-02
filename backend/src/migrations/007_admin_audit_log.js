// Append-only record of every admin action (who, what, to whom, from where).
// admin_account_id is NULL for actions taken with the break-glass ADMIN_KEY
// or from the setAdmin CLI script; admin_username is copied so the history
// survives the admin's account being deleted.
module.exports = {
  version: "007_admin_audit_log",
  name: "add admin audit log",
  up: async (db) => {
    await db.query(`
      CREATE TABLE IF NOT EXISTS admin_audit_log (
        id BIGSERIAL PRIMARY KEY,
        admin_account_id INTEGER REFERENCES accounts(id) ON DELETE SET NULL,
        admin_username TEXT NOT NULL,
        via TEXT NOT NULL,
        action TEXT NOT NULL,
        target TEXT,
        details TEXT,
        ip TEXT,
        created_at BIGINT NOT NULL
      );
    `);
    await db.query(`
      CREATE INDEX IF NOT EXISTS idx_admin_audit_log_created_at
        ON admin_audit_log(created_at DESC);
    `);
  },
};
