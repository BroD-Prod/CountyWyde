// Managing who is an admin, from the admin page.
//
//   GET    /admin/admins                                  -> { admins }
//   POST   /admin/admins  { username, password, create? } -> make an account an admin
//   DELETE /admin/admins  { id, password }                -> remove admin rights
//
// POST grants admin to an existing account. If there's no account with that
// email, it answers 404 with code "account_not_found"; sending it again with
// create: true makes an admin-only account (no county) and returns its
// one-time password, which is shown once and never stored.
//
// Changes need the acting admin's password again on top of the usual admin
// checks (requireAdmin: authenticator-app sign-in, recent session, site
// Origin). Admins can't remove themselves, and the last admin can't be
// removed. Every change is audit-logged and emailed to all admins (on removal,
// also to the person removed). The same actions from the server:
// src/scripts/setAdmin.js.
const bcrypt = require("bcrypt");
const db = require("../lib/db");
const helperController = require("./helperController");
const { requireAdmin, logAdminAction } = require("../lib/adminAuth");
const { notifyAdmins } = require("../lib/adminAlerts");
const {
  normalizeUsername,
  isValidEmail,
  findAccount,
  createAdminOnlyAccount,
} = require("../lib/adminAccounts");

const MAX_JSON_BYTES = 16 * 1024;
// Wrong passwords allowed per admin before a pause, so a hijacked admin
// session can't be used to guess the password.
const MAX_PASSWORD_FAILURES = 5;
const PASSWORD_FAILURE_WINDOW_MS = 15 * 60 * 1000;
const passwordFailures = new Map();

function send(res, status, body) {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json");
  res.setHeader("Cache-Control", "no-store");
  res.end(JSON.stringify(body));
}

// The acting admin's password, checked again for every change. Sends the
// error response itself and returns false when it doesn't match.
async function confirmPassword(admin, password, res) {
  if (!admin.id) {
    // ADMIN_KEY access has no account (and so no password).
    send(res, 403, { error: "Use src/scripts/setAdmin.js on the server to change admins." });
    return false;
  }
  const now = Date.now();
  const failures = passwordFailures.get(admin.id);
  if (failures && failures.resetAt > now && failures.count >= MAX_PASSWORD_FAILURES) {
    send(res, 429, { error: "Too many wrong passwords. Try again in 15 minutes." });
    return false;
  }

  const row = await db.prepare("SELECT password_hash FROM accounts WHERE id = ?").get(admin.id);
  const ok =
    typeof password === "string" &&
    password.length > 0 &&
    password.length <= 1024 &&
    Boolean(row?.password_hash) &&
    (await bcrypt.compare(password, row.password_hash));
  if (ok) {
    passwordFailures.delete(admin.id);
    return true;
  }

  const current = failures && failures.resetAt > now
    ? failures
    : { count: 0, resetAt: now + PASSWORD_FAILURE_WINDOW_MS };
  current.count += 1;
  passwordFailures.set(admin.id, current);
  send(res, 403, { error: "Your password is incorrect.", code: "bad_password" });
  return false;
}

async function listAdmins(req, res) {
  const admin = await requireAdmin(req, res);
  if (!admin) return;
  try {
    const rows = await db
      .prepare(
        `SELECT a.id, a.username, a.county, a.must_change_password, a.totp_enabled_at,
                st.abbreviation AS state_abbreviation
           FROM accounts a
           LEFT JOIN states st ON st.id = a.state_id
          WHERE a.is_admin = TRUE
          ORDER BY a.username ASC`,
      )
      .all();
    send(res, 200, {
      admins: rows.map((row) => ({
        id: row.id,
        username: row.username,
        county: row.county || null,
        stateAbbreviation: row.state_abbreviation || null,
        // Not signed in yet: still on the one-time password.
        pendingFirstSignIn: Boolean(row.must_change_password),
        authenticatorSetUp: Boolean(row.totp_enabled_at),
        isYou: row.id === admin.id,
      })),
    });
  } catch {
    send(res, 500, { error: "Failed to load admins" });
  }
}

async function grantAdmin(req, res) {
  const admin = await requireAdmin(req, res);
  if (!admin) return;
  try {
    const body = await helperController.parseJsonBody(req, MAX_JSON_BYTES);
    const username = normalizeUsername(body.username);
    if (!isValidEmail(username)) {
      send(res, 400, { error: "Enter the new admin's email address." });
      return;
    }
    if (!(await confirmPassword(admin, body.password, res))) return;

    let account = await findAccount(username);
    let temporaryPassword = null;
    if (!account) {
      if (body.create !== true) {
        send(res, 404, {
          error: `There's no account for ${username}.`,
          code: "account_not_found",
        });
        return;
      }
      try {
        ({ account, password: temporaryPassword } = await createAdminOnlyAccount(username));
      } catch (error) {
        if (error?.code === "23505") {
          // Created by someone else a moment ago.
          send(res, 409, { error: `An account for ${username} already exists. Try again.` });
          return;
        }
        throw error;
      }
      await logAdminAction(admin, req, "admin.create_account", account.username, {
        accountId: account.id,
      });
    } else if (account.is_admin) {
      send(res, 409, { error: `${account.username} is already an admin.` });
      return;
    }

    await db.prepare("UPDATE accounts SET is_admin = TRUE WHERE id = ?").run(account.id);
    await logAdminAction(admin, req, "admin.grant", account.username, { accountId: account.id });
    await notifyAdmins(`New admin: ${account.username}`, [
      `${account.username} was made a CountyWyde admin by ${admin.username}.`,
      temporaryPassword ? "A new admin-only account (no county) was created for them." : "",
    ].filter(Boolean));

    send(res, 200, {
      message: temporaryPassword
        ? `Created an admin account for ${account.username}.`
        : `${account.username} is now an admin.`,
      account: { id: account.id, username: account.username },
      ...(temporaryPassword ? { temporaryPassword } : {}),
    });
  } catch (error) {
    helperController.sendRequestError(res, error);
  }
}

async function revokeAdmin(req, res) {
  const admin = await requireAdmin(req, res);
  if (!admin) return;
  try {
    const body = await helperController.parseJsonBody(req, MAX_JSON_BYTES);
    const id = Number(body.id);
    if (!Number.isInteger(id) || id <= 0) {
      send(res, 400, { error: "id is required" });
      return;
    }
    if (id === admin.id) {
      send(res, 400, { error: "You can't remove your own admin rights. Ask another admin." });
      return;
    }
    if (!(await confirmPassword(admin, body.password, res))) return;

    // Locking every admin row makes the "last admin" check safe against two
    // removals at once.
    const result = await db.transaction(async (tx) => {
      const admins = await tx.all("SELECT id, username FROM accounts WHERE is_admin = TRUE FOR UPDATE");
      const target = admins.find((row) => Number(row.id) === id);
      if (!target) return { status: 404, error: "That account isn't an admin." };
      if (admins.length <= 1) return { status: 409, error: "The last admin can't be removed." };
      await tx.run("UPDATE accounts SET is_admin = FALSE WHERE id = ?", [id]);
      await tx.run("DELETE FROM sessions WHERE user_id = ?", [id]);
      return { target };
    });
    if (result.error) {
      send(res, result.status, { error: result.error });
      return;
    }

    const { target } = result;
    await logAdminAction(admin, req, "admin.revoke", target.username, { accountId: id });
    await notifyAdmins(
      `Admin removed: ${target.username}`,
      [
        `${target.username} is no longer a CountyWyde admin and has been signed out.`,
        `Removed by: ${admin.username}`,
      ],
      { extraRecipients: [target.username] },
    );
    send(res, 200, { message: `${target.username} is no longer an admin.` });
  } catch (error) {
    helperController.sendRequestError(res, error);
  }
}

module.exports = { listAdmins, grantAdmin, revokeAdmin };
