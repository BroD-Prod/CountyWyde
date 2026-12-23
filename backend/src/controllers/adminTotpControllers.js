// Authenticator-app setup for admins.
//
//   POST /admin/totp/setup    { password }  -> { secret, otpauthUrl }
//   POST /admin/totp/confirm  { code }      -> app is now required at sign-in
//
// Setup needs the admin's password again on top of a recent admin session,
// and the new secret only takes effect once a code from the app confirms it.
// Once set, the app can't be changed or removed from the web: a lost phone is
// reset from the server with `npm run admin:reset-2fa -- <email>`. Each step
// is audit-logged and emailed to every admin.
const bcrypt = require("bcrypt");
const db = require("../lib/db");
const totp = require("../lib/totp");
const helperController = require("./helperController");
const { requireAdmin, logAdminAction } = require("../lib/adminAuth");
const { notifyAdmins } = require("../lib/adminAlerts");
const { getClientIp } = require("../lib/clientIp");

const MAX_JSON_BYTES = 16 * 1024;
const PENDING_SECRET_TTL_MS = 15 * 60 * 1000;
// Wrong codes allowed per setup attempt (counted in the database, so rotating
// IP addresses doesn't help); after that, setup starts over with the password.
const MAX_CONFIRM_ATTEMPTS = 5;
const RATE_WINDOW_MS = 60 * 1000;
const RATE_LIMIT = 10;
const rateWindow = new Map();

function send(res, status, body) {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json");
  res.setHeader("Cache-Control", "no-store");
  res.end(JSON.stringify(body));
}

function rateLimited(req, bucket, res) {
  const now = Date.now();
  const key = `${bucket}:${getClientIp(req)}`;
  const state = rateWindow.get(key);
  if (!state || state.resetAt <= now) {
    rateWindow.set(key, { count: 1, resetAt: now + RATE_WINDOW_MS });
    return false;
  }
  state.count += 1;
  if (state.count > RATE_LIMIT) {
    send(res, 429, { error: "Too many requests, please retry shortly" });
    return true;
  }
  return false;
}

async function setupTotp(req, res) {
  if (rateLimited(req, "totp-setup", res)) return;
  const admin = await requireAdmin(req, res, { allowTotpSetup: true });
  if (!admin) return;
  if (admin.via !== "session") {
    send(res, 403, { error: "Sign in with your own admin account to set up an authenticator app." });
    return;
  }
  if (admin.totpEnabled) {
    send(res, 409, {
      error: "An authenticator app is already set up. Ask a server operator to reset it if you lost it.",
      code: "totp_already_enabled",
    });
    return;
  }

  let body;
  try {
    body = await helperController.parseJsonBody(req, MAX_JSON_BYTES);
  } catch (error) {
    send(res, error.message === "Payload too large" ? 413 : 400, { error: "Invalid JSON body" });
    return;
  }

  const account = await db
    .prepare("SELECT id, username, password_hash FROM accounts WHERE id = ?")
    .get(admin.id);
  const password = String(body?.password || "");
  if (!account || !password || !(await bcrypt.compare(password, account.password_hash))) {
    send(res, 401, { error: "Password is incorrect" });
    return;
  }

  let encrypted;
  const secret = totp.generateSecret();
  try {
    encrypted = totp.encryptSecret(secret, account.id);
  } catch (error) {
    console.error("[totp] cannot set up an authenticator app:", error.message);
    send(res, 503, { error: "Authenticator apps aren't configured on this server yet." });
    return;
  }

  await db
    .prepare(
      `UPDATE accounts SET totp_pending_secret_enc = ?, totp_pending_created_at = ?,
              totp_pending_attempts = 0
        WHERE id = ? AND totp_enabled_at IS NULL`,
    )
    .run(encrypted, Date.now(), account.id);

  send(res, 200, {
    secret,
    otpauthUrl: totp.otpauthUrl(secret, account.username),
    expiresInSeconds: PENDING_SECRET_TTL_MS / 1000,
  });
}

async function confirmTotp(req, res) {
  if (rateLimited(req, "totp-confirm", res)) return;
  const admin = await requireAdmin(req, res, { allowTotpSetup: true });
  if (!admin) return;
  if (admin.via !== "session") {
    send(res, 403, { error: "Sign in with your own admin account to set up an authenticator app." });
    return;
  }
  if (admin.totpEnabled) {
    send(res, 409, { error: "An authenticator app is already set up.", code: "totp_already_enabled" });
    return;
  }

  let body;
  try {
    body = await helperController.parseJsonBody(req, MAX_JSON_BYTES);
  } catch (error) {
    send(res, error.message === "Payload too large" ? 413 : 400, { error: "Invalid JSON body" });
    return;
  }

  const account = await db
    .prepare(
      `SELECT id, username, totp_pending_secret_enc, totp_pending_created_at, totp_pending_attempts
         FROM accounts WHERE id = ?`,
    )
    .get(admin.id);
  const pendingAge = Date.now() - Number(account?.totp_pending_created_at || 0);
  if (!account?.totp_pending_secret_enc || pendingAge > PENDING_SECRET_TTL_MS) {
    send(res, 400, { error: "Start the setup again: the setup code has expired." });
    return;
  }

  let secret;
  try {
    secret = totp.decryptSecret(account.totp_pending_secret_enc, account.id);
  } catch (error) {
    console.error("[totp] could not read pending secret:", error.message);
    send(res, 400, { error: "Start the setup again." });
    return;
  }

  const step = totp.verifyCode(secret, body?.code);
  if (step === null) {
    // Count the miss atomically; the attempt that reaches the limit discards
    // the pending secret.
    const counted = await db
      .prepare(
        `UPDATE accounts SET totp_pending_attempts = totp_pending_attempts + 1
          WHERE id = ? AND totp_pending_secret_enc = ?
          RETURNING totp_pending_attempts`,
      )
      .get(account.id, account.totp_pending_secret_enc);
    if (!counted || Number(counted.totp_pending_attempts) >= MAX_CONFIRM_ATTEMPTS) {
      await db
        .prepare(
          `UPDATE accounts SET totp_pending_secret_enc = NULL, totp_pending_created_at = NULL,
                  totp_pending_attempts = 0
            WHERE id = ? AND totp_pending_secret_enc = ?`,
        )
        .run(account.id, account.totp_pending_secret_enc);
      send(res, 400, {
        error: "Too many wrong codes. Start the setup again.",
        code: "totp_setup_restart",
      });
      return;
    }
    send(res, 400, { error: "That code didn't match. Check the time on your phone and try again." });
    return;
  }

  const now = Date.now();
  const enabled = await db
    .prepare(
      `UPDATE accounts
          SET totp_secret_enc = totp_pending_secret_enc,
              totp_enabled_at = ?,
              totp_last_step = ?,
              totp_pending_secret_enc = NULL,
              totp_pending_created_at = NULL,
              totp_pending_attempts = 0
        WHERE id = ? AND totp_enabled_at IS NULL AND totp_pending_secret_enc = ?`,
    )
    .run(now, step, account.id, account.totp_pending_secret_enc);
  if (Number(enabled?.changes) !== 1) {
    send(res, 409, { error: "Setup changed in another window. Start again." });
    return;
  }

  // This browser just proved it has the app: mark its session as app-verified.
  // Every other session for the account (made with emailed codes) ends.
  const tokenHash = helperController.hashToken(admin.sessionToken);
  await db.prepare("UPDATE sessions SET mfa_method = 'totp' WHERE token = ?").run(tokenHash);
  await db
    .prepare("DELETE FROM sessions WHERE user_id = ? AND token <> ?")
    .run(account.id, tokenHash);

  await logAdminAction(admin, req, "admin.totp_enroll", account.username, null);
  await notifyAdmins(`Authenticator app set up: ${account.username}`, [
    `${account.username} set up an authenticator app for CountyWyde admin sign-in.`,
    `IP address: ${getClientIp(req)}`,
  ]);

  send(res, 200, { message: "Authenticator app set up. You'll use it every time you sign in." });
}

module.exports = { setupTotp, confirmTotp };
