// Email every CountyWyde admin about security-relevant admin events:
//  - someone was made an admin, or had admin removed;
//  - an admin set up or reset their authenticator app;
//  - an admin signed in from an IP address they haven't used before.
//
// Alerts never block or undo what triggered them: a delivery failure is only
// logged. Outside production, an undeliverable alert is printed instead.
const db = require("./db");

function emailModule() {
  // Loaded lazily so tests can replace it in require.cache first.
  return require("./email");
}

async function adminEmails() {
  const rows = await db
    .prepare("SELECT username FROM accounts WHERE is_admin = TRUE AND approved = TRUE")
    .all();
  return rows
    .map((row) => String(row.username || "").trim().toLowerCase())
    .filter((email) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email));
}

/**
 * @param {string} subject
 * @param {string[]} lines
 * @param {{ extraRecipients?: string[] }} [options] e.g. someone who just lost admin
 */
async function notifyAdmins(subject, lines, { extraRecipients = [] } = {}) {
  try {
    const recipients = [
      ...new Set([...(await adminEmails()), ...extraRecipients.map((e) => String(e).toLowerCase())]),
    ];
    if (recipients.length === 0) return;
    const body = [...lines, "", `Time: ${new Date().toISOString()}`];
    try {
      await emailModule().sendAdminAlertEmail({ toEmails: recipients, subject, lines: body });
    } catch (error) {
      if (process.env.NODE_ENV === "production") throw error;
      console.info(`[adminAlert] (not emailed: ${error.message}) ${subject}\n  ${body.join("\n  ")}`);
    }
  } catch (error) {
    console.error("[adminAlert] failed to send", subject, error?.message);
  }
}

/**
 * Remember where an admin signed in from, and alert the admins the first
 * time an address is seen for that admin.
 */
async function recordAdminSignIn({ accountId, username, ip, userAgent }) {
  try {
    const now = Date.now();
    const inserted = await db
      .prepare(
        `INSERT INTO admin_known_ips (account_id, ip, first_seen_at, last_seen_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT (account_id, ip) DO UPDATE SET last_seen_at = excluded.last_seen_at
         RETURNING (xmax = 0) AS is_new`,
      )
      .get(accountId, ip, now, now);
    if (inserted?.is_new) {
      await notifyAdmins(`Admin sign-in from a new address: ${username}`, [
        `${username} signed in to CountyWyde from an address not seen for this admin before.`,
        "",
        `IP address: ${ip}`,
        `Browser: ${String(userAgent || "unknown").slice(0, 200)}`,
      ]);
    }
  } catch (error) {
    console.error("[adminAlert] failed to record admin sign-in", error?.message);
  }
}

module.exports = { notifyAdmins, recordAdminSignIn };
