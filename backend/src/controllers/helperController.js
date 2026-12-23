const crypto = require("crypto");
const db = require("../lib/db");

const DEFAULT_MAX_JSON_BYTES = 1 * 1024 * 1024;

function parseCookies(cookieHeader) {
  const out = {};
  if (!cookieHeader) return out;

  const parts = cookieHeader.split(";");
  for (const part of parts) {
    const separator = part.indexOf("=");
    if (separator === -1) continue;

    const key = part.slice(0, separator).trim();
    const value = decodeURIComponent(part.slice(separator + 1).trim());
    out[key] = value;
  }

  return out;
}

function parseJsonBody(req, maxBytes = DEFAULT_MAX_JSON_BYTES) {
  return new Promise((resolve, reject) => {
    let body = "";
    let tooLarge = false;

    req.on("data", (chunk) => {
      if (tooLarge) {
        return;
      }

      body += chunk.toString();
      if (Buffer.byteLength(body, "utf8") > maxBytes) {
        tooLarge = true;
        reject(new Error("Payload too large"));
      }
    });

    req.on("end", () => {
      if (tooLarge) {
        return;
      }

      try {
        resolve(body ? JSON.parse(body) : {});
      } catch {
        reject(new Error("Invalid JSON body"));
      }
    });

    req.on("error", reject);
  });
}

function hashToken(token) {
  return crypto.createHash("sha256").update(String(token)).digest("hex");
}

async function getAuthenticatedUser(req, options = {}) {
  const { includeState = false, cleanupExpired = true } = options;

  const cookies = parseCookies(req.headers.cookie);
  const token = cookies.session_token;

  if (!token) {
    return null;
  }

  const tokenHash = hashToken(token);
  const now = Date.now();

  if (cleanupExpired) {
    await db.prepare("DELETE FROM sessions WHERE expires_at <= ?").run(now);
  }

  if (includeState) {
    return (
      (await db
        .prepare(
          `SELECT a.id, a.username, a.county, a.must_change_password, a.is_admin,
                 st.name AS state_name, st.abbreviation AS state_abbreviation
             FROM sessions s
             JOIN accounts a ON a.id = s.user_id
             -- LEFT: admin-only accounts (admin:set --create) have no state;
             -- an inner join made them look signed out. Callers that need a
             -- county/state check for it themselves.
             LEFT JOIN states st ON st.id = a.state_id
             WHERE s.token = ? AND s.expires_at > ?`,
        )
        .get(tokenHash, now)) || null
    );
  }

  return (
    (await db
      .prepare(
        "SELECT a.id, a.username, a.county, a.must_change_password, a.is_admin FROM sessions s JOIN accounts a ON a.id = s.user_id WHERE s.token = ? AND s.expires_at > ?",
      )
      .get(tokenHash, now)) || null
  );
}

// Errors whose message is written for the person making the request. Anything
// else (database, bcrypt, email provider…) is logged and replaced with a
// generic message, so internals such as table and column names never leak.
const CLIENT_SAFE_ERRORS = new Map([
  ["Payload too large", 413],
  ["Invalid JSON body", 400],
]);

function sendRequestError(res, error, fallback = "Something went wrong. Please try again.") {
  const message = String(error?.message || "");
  const status = CLIENT_SAFE_ERRORS.get(message);
  res.setHeader("Content-Type", "application/json");
  if (status) {
    res.statusCode = status;
    res.end(JSON.stringify({ error: message }));
    return;
  }
  console.error("[request] unexpected error:", message);
  res.statusCode = 500;
  res.end(JSON.stringify({ error: fallback }));
}

module.exports = {
  sendRequestError,
  parseCookies,
  parseJsonBody,
  hashToken,
  getAuthenticatedUser,
};
