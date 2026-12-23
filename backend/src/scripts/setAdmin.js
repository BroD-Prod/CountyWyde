require("dotenv").config();
const os = require("node:os");
const crypto = require("node:crypto");
const bcrypt = require("bcrypt");
const db = require("../lib/db");
const { logAdminAction } = require("../lib/adminAuth");
const { notifyAdmins } = require("../lib/adminAlerts");

const SALT_ROUNDS = 12; // same as accountControllers.js

function temporaryPassword(length = 20) {
    let output = "";
    while (output.length < length) {
        output += crypto.randomBytes(length).toString("base64").replace(/[^a-zA-Z0-9]/g, "");
    }
    return output.slice(0, length);
}

// Create an admin-only account: approved, no county, and a one-time
// password that must be changed at first sign-in. This is how the first
// admin gets in, since account requests can only be approved from /admin.
async function createAdminAccount(username) {
    const password = temporaryPassword();
    const passwordHash = await bcrypt.hash(password, SALT_ROUNDS);
    const account = await db
        .prepare(
            `INSERT INTO accounts (username, password_hash, county, state_id, approved, must_change_password, is_admin)
             VALUES (?, ?, '', NULL, TRUE, TRUE, FALSE)
             RETURNING id, username, is_admin`,
        )
        .get(username, passwordHash);
    return { account, password };
}

const USAGE = `Usage:
  node src/scripts/setAdmin.js <email>            make an existing account an admin
  node src/scripts/setAdmin.js <email> false      remove admin rights (signs them out)
  node src/scripts/setAdmin.js <email> --create   create an admin-only account (no county)
                                                  if none exists, and print a one-time password`;

async function main() {
    const args = process.argv.slice(2);
    const create = args.includes("--create");
    const [usernameArg, flagArg] = args.filter((arg) => arg !== "--create");
    const username = String(usernameArg || "").trim().toLowerCase();
    const isAdmin = flagArg === undefined ? true : flagArg !== "false";

    if (!username || (create && !isAdmin)) {
        console.error(USAGE);
        process.exitCode = 1;
        return;
    }
    if (create && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(username)) {
        console.error("The username must be an email address (sign-in codes are emailed to it).");
        process.exitCode = 1;
        return;
    }

    let account = await db
        .prepare("SELECT id, username, is_admin FROM accounts WHERE LOWER(username) = LOWER(?) LIMIT 1")
        .get(username);

    let temporary = null;
    if (!account && create) {
        ({ account, password: temporary } = await createAdminAccount(username));
        await logAdminAction(
            { id: null, username: `cli:${os.userInfo().username}`, via: "cli" },
            null,
            "admin.create_account",
            account.username,
            { accountId: account.id },
        );
    }

    if (!account) {
        console.error(`No account found for username: ${username}`);
        console.error("Add --create to create an admin-only account with this email.");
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
    if (temporary) {
        console.log("");
        console.log(`Created the account. One-time password: ${temporary}`);
        console.log("Sign in with it; you'll be asked to choose a new password, then to");
        console.log("enter the code emailed to you. This password is not stored or shown again.");
    }
    if (isAdmin) {
        console.log("They'll be asked to set up an authenticator app the first time they open /admin.");
    }
}

main()
    .catch((error) => {
        console.error("Failed to update admin flag:", error.message || error);
        process.exitCode = 1;
    })
    // Let startup migrations finish before closing the pool, even when main()
    // returned early (bad arguments), or pg throws "pool after end".
    .finally(async () => {
        await db.ready.catch(() => {});
        await db.pool.end();
    });
