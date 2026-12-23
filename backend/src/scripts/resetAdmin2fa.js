// Remove an admin's authenticator app, e.g. after a lost phone:
//   npm run admin:reset-2fa -- someone@county.gov
// Signs them out everywhere; they set up a new app the next time they open
// /admin (after signing in with an emailed code). Audit-logged and emailed
// to every admin.
require("dotenv").config();
const os = require("node:os");
const db = require("../lib/db");
const { logAdminAction } = require("../lib/adminAuth");
const { notifyAdmins } = require("../lib/adminAlerts");

async function main() {
    const username = String(process.argv[2] || "").trim().toLowerCase();
    if (!username) {
        console.error("Usage: npm run admin:reset-2fa -- <email>");
        process.exitCode = 1;
        return;
    }

    const account = await db
        .prepare("SELECT id, username, totp_enabled_at FROM accounts WHERE LOWER(username) = LOWER(?) LIMIT 1")
        .get(username);
    if (!account) {
        console.error(`No account found for username: ${username}`);
        process.exitCode = 1;
        return;
    }

    await db
        .prepare(
            `UPDATE accounts
                SET totp_secret_enc = NULL, totp_enabled_at = NULL, totp_last_step = NULL,
                    totp_pending_secret_enc = NULL, totp_pending_created_at = NULL,
                    totp_pending_attempts = 0
              WHERE id = ?`,
        )
        .run(account.id);
    await db.prepare("DELETE FROM sessions WHERE user_id = ?").run(account.id);
    await db.prepare("DELETE FROM account_2fa_challenges WHERE user_id = ?").run(account.id);

    const operator = `cli:${os.userInfo().username}`;
    await logAdminAction(
        { id: null, username: operator, via: "cli" },
        null,
        "admin.totp_reset",
        account.username,
        { accountId: account.id, hadApp: Boolean(account.totp_enabled_at) },
    );
    await notifyAdmins(`Authenticator app reset: ${account.username}`, [
        `The authenticator app for ${account.username} was removed from the server command line, and they were signed out.`,
        `Run by: ${os.userInfo().username} on ${os.hostname()}`,
    ], { extraRecipients: [account.username] });

    console.log(`Authenticator app removed for ${account.username}; they've been signed out.`);
}

main()
    .catch((error) => {
        console.error("Failed to reset authenticator app:", error.message || error);
        process.exitCode = 1;
    })
    .finally(() => db.pool.end());
