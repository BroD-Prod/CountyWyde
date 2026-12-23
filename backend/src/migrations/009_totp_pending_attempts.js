// Count wrong codes while confirming a new authenticator app, so each setup
// attempt allows only a few guesses regardless of how many IPs they come from.
module.exports = {
  version: "009_totp_pending_attempts",
  name: "limit wrong codes during authenticator setup",
  up: async (db) => {
    await db.query(`
      ALTER TABLE accounts
        ADD COLUMN IF NOT EXISTS totp_pending_attempts INTEGER NOT NULL DEFAULT 0;
    `);
  },
};
