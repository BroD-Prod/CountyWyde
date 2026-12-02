// Single gate for every /admin/* endpoint.
//
// Admins are real accounts flagged is_admin (src/scripts/setAdmin.js), signed
// in with password + emailed 2FA like everyone else. On top of a valid
// session, admin requests must:
//   - come from a recent sign-in (ADMIN_SESSION_MAX_AGE_MINUTES, default 4h),
//     so a session left open on a shared computer can't be used all day;
//   - for anything that changes state, carry an Origin header from the
//     CountyWyde frontend (CSRF defence on top of the SameSite=Strict cookie);
//   - not be in the middle of a forced password change.
//
// The old shared ADMIN_KEY header is off by default. It can be re-enabled
// for scripts/emergencies with ADMIN_KEY_ENABLED=true and a key of at least
// 32 characters; it never works from a browser and every use is audit-logged.
const crypto = require("node:crypto");
const db = require("./db");
const { parseCookies, hashToken } = require("../controllers/helperController");
const { isAllowedOrigin } = require("./origins");

const MIN_ADMIN_KEY_LENGTH = 32;
const MUTATING_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

function adminSessionMaxAgeMs() {
  const minutes = Number(process.env.ADMIN_SESSION_MAX_AGE_MINUTES);
  return (Number.isFinite(minutes) && minutes > 0 ? minutes : 240) * 60 * 1000;
}

function breakGlassKey() {
  if (process.env.ADMIN_KEY_ENABLED !== "true") return null;
  const key = String(process.env.ADMIN_KEY || "").trim();
  return key.length >= MIN_ADMIN_KEY_LENGTH ? key : null;
}

function keyMatches(provided, expected) {
  const a = Buffer.from(String(provided || ""));
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function clientIp(req) {
  const forwardedFor = String(req.headers["x-forwarded-for"] || "")
    .split(",")
    .map((hop) => hop.trim())
    .filter(Boolean);
  return forwardedFor.at(-1) || req.socket?.remoteAddress || "unknown";
}

function deny(res, status, error, code) {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json");
  res.setHeader("Cache-Control", "no-store");
  res.end(JSON.stringify({ error, code }));
  return null;
}

/**
 * Resolve the admin making this request, or respond 401/403 and return null.
 * @returns {Promise<{ id: number|null, username: string, via: "session"|"key" } | null>}
 */
async function requireAdmin(req, res) {
  res.setHeader("Cache-Control", "no-store");

  const providedKey = req.headers["x-admin-key"];
  if (providedKey !== undefined) {
    const key = breakGlassKey();
    // Browsers always send Origin on cross-origin fetches; the key is for
    // server-side scripts only, so it must never be typed into a web page.
    if (key && !req.headers.origin && keyMatches(providedKey, key)) {
      return { id: null, username: "ADMIN_KEY", via: "key" };
    }
    return deny(res, 403, "Admin key access is disabled. Sign in with an admin account.", "admin_key_disabled");
  }

  const token = parseCookies(req.headers.cookie).session_token;
  if (!token) {
    return deny(res, 401, "Sign in with an admin account.", "admin_login_required");
  }

  const session = await db
    .prepare(
      `SELECT a.id, a.username, a.is_admin, a.must_change_password, s.created_at
         FROM sessions s
         JOIN accounts a ON a.id = s.user_id
        WHERE s.token = ? AND s.expires_at > ?`,
    )
    .get(hashToken(token), Date.now());

  if (!session) {
    return deny(res, 401, "Sign in with an admin account.", "admin_login_required");
  }
  if (!session.is_admin) {
    return deny(res, 403, "This account is not an administrator.", "not_admin");
  }
  if (session.must_change_password) {
    return deny(res, 403, "Change your password before using admin tools.", "password_change_required");
  }
  if (Date.now() - Number(session.created_at) > adminSessionMaxAgeMs()) {
    return deny(res, 401, "For security, sign in again to use admin tools.", "admin_reauth_required");
  }
  if (MUTATING_METHODS.has(req.method) && !isAllowedOrigin(req)) {
    return deny(res, 403, "Admin changes must come from the CountyWyde site.", "bad_origin");
  }

  return { id: session.id, username: session.username, via: "session" };
}

/**
 * Record an admin action. Never throws: a logging failure must not undo or
 * hide the action itself, but it is reported to the server log.
 */
async function logAdminAction(admin, req, action, target, details) {
  try {
    await db
      .prepare(
        `INSERT INTO admin_audit_log
           (admin_account_id, admin_username, via, action, target, details, ip, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        admin?.id ?? null,
        admin?.username || "unknown",
        admin?.via || "unknown",
        action,
        target == null ? null : String(target).slice(0, 500),
        details == null ? null : JSON.stringify(details).slice(0, 4000),
        req ? clientIp(req) : null,
        Date.now(),
      );
  } catch (error) {
    console.error("[adminAudit] failed to record", action, error?.message);
  }
}

module.exports = {
  requireAdmin,
  logAdminAction,
  MIN_ADMIN_KEY_LENGTH,
};
