require("dotenv").config();
const os = require("node:os");
const db = require("../lib/db");
const { logAdminAction } = require("../lib/adminAuth");
const { notifyAdmins } = require("../lib/adminAlerts");

async function main() {
    const [usernameArg, flagArg] = process.argv.slice(2);
    const username = String(usernameArg || "").trim().toLowerCase();
    const isAdmin = flagArg === undefined ? true : flagArg !== "false";

    if (!username) {
        console.error("Usage: node src/scripts/setAdmin.js <username> [true|false]");
        process.exitCode = 1;
        return;
    }

    const account = await db
        .prepare("SELECT id, username, is_admin FROM accounts WHERE LOWER(username) = LOWER(?) LIMIT 1")
        .get(username);

    if (!account) {
        console.error(`No account found for username: ${username}`);
        process.exitCode = 1;
        return;
    }

    await db
        .prepare("UPDATE accounts SET is_admin = ? WHERE id = ?")
        .run(isAdmin, account.id);
    if (!isAdmin) {
        // Removing admin rights also ends their sessions, so an open admin
        // tab can't keep working until it happens to expire.
        await db.prepare("DELETE FROM sessions WHERE user_id = ?").run(account.id);
    }
    await logAdminAction(
        { id: null, username: `cli:${os.userInfo().username}`, via: "cli" },
        null,
        isAdmin ? "admin.grant" : "admin.revoke",
        account.username,
        { accountId: account.id },
    );

    // Tell every admin (and, on removal, the person removed).
    await notifyAdmins(
        isAdmin ? `New admin: ${account.username}` : `Admin removed: ${account.username}`,
        [
            isAdmin
                ? `${account.username} was made a CountyWyde admin from the server command line.`
                : `${account.username} is no longer a CountyWyde admin and has been signed out.`,
            `Run by: ${os.userInfo().username} on ${os.hostname()}`,
        ],
        { extraRecipients: isAdmin ? [] : [account.username] },
    );

    console.log(
        `${account.username} is now ${isAdmin ? "an admin" : "no longer an admin"}.`,
    );
    if (isAdmin) {
        console.log("They'll be asked to set up an authenticator app the first time they open /admin.");
    }
}

main()
    .catch((error) => {
        console.error("Failed to update admin flag:", error.message || error);
        process.exitCode = 1;
    })
    .finally(() => db.pool.end());
