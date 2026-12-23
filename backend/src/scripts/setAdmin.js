require("dotenv").config();
const os = require("node:os");
const db = require("../lib/db");
const {
    normalizeUsername,
    isValidEmail,
    findAccount,
    createAdminOnlyAccount,
    setAdminFlag,
} = require("../lib/adminAccounts");
const { logAdminAction } = require("../lib/adminAuth");
const { notifyAdmins } = require("../lib/adminAlerts");

const USAGE = `Usage:
  node src/scripts/setAdmin.js <email>            make an existing account an admin
  node src/scripts/setAdmin.js <email> false      remove admin rights (signs them out)
  node src/scripts/setAdmin.js <email> --create   create an admin-only account (no county)
                                                  if none exists, and print a one-time password`;

async function main() {
    const args = process.argv.slice(2);
    const create = args.includes("--create");
    const [usernameArg, flagArg] = args.filter((arg) => arg !== "--create");
    const username = normalizeUsername(usernameArg);
    const isAdmin = flagArg === undefined ? true : flagArg !== "false";

    if (!username || (create && !isAdmin)) {
        console.error(USAGE);
        process.exitCode = 1;
        return;
    }
    if (create && !isValidEmail(username)) {
        console.error("The username must be an email address (sign-in codes are emailed to it).");
        process.exitCode = 1;
        return;
    }

    let account = await findAccount(username);

    let temporary = null;
    if (!account && create) {
        ({ account, password: temporary } = await createAdminOnlyAccount(username));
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

    await setAdminFlag(account.id, isAdmin);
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
