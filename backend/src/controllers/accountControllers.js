const bcrypt = require("bcrypt");
const crypto = require("crypto");
const db = require("../lib/db");
const security = require("../lib/security");
const { sendTwoFactorEmail, sendPasswordResetEmail } = require("../lib/email");
const helperController = require("./helperController");
const { requireAdmin, logAdminAction } = require("../lib/adminAuth");
const { getClientIp: resolveClientIp } = require("../lib/clientIp");
const totp = require("../lib/totp");
const { recordAdminSignIn } = require("../lib/adminAlerts");
const {
  normalizeCounty,
  isCountyFormatValid,
  getRegisteredCounties,
  getRegisteredStates,
} = require("../lib/countyRegistry");

const SALT_ROUNDS = 12;
const MAX_JSON_BYTES = 1 * 1024 * 1024;
const SESSION_MAX_AGE_SECONDS = 86400;
const SESSION_MAX_AGE_MS = SESSION_MAX_AGE_SECONDS * 1000;
const TWO_FACTOR_COOKIE_MAX_AGE_SECONDS = 15 * 60;
const TWO_FACTOR_TTL_MS = 10 * 60 * 1000;
const TWO_FACTOR_MAX_ATTEMPTS = 5;
const TWO_FACTOR_RESEND_COOLDOWN_MS = 45 * 1000;
const TWO_FACTOR_CODE_LENGTH = 6;
const PASSWORD_RESET_TTL_MS = 30 * 60 * 1000;

const RATE_LIMIT_WINDOW_MS = 60 * 1000;
const LOGIN_RATE_LIMIT = 10;
const SIGNUP_RATE_LIMIT = 10;
const DELETE_RATE_LIMIT = 10;
const UPDATE_RATE_LIMIT = 30;
const CHANGE_PASSWORD_RATE_LIMIT = 20;
const FORGOT_PASSWORD_RATE_LIMIT = 10;
const RESET_PASSWORD_RATE_LIMIT = 10;
const rateWindow = new Map();

function getClientIp(req) {
  return resolveClientIp(req);
}

function checkRateLimit(req, bucket, limit, res) {
  const now = Date.now();
  const key = `${bucket}:${getClientIp(req)}`;
  const state = rateWindow.get(key);

  if (!state || state.resetAt <= now) {
    rateWindow.set(key, { count: 1, resetAt: now + RATE_LIMIT_WINDOW_MS });
    return false;
  }

  state.count += 1;
  if (state.count > limit) {
    res.statusCode = 429;
    res.setHeader("Content-Type", "application/json");
    res.end(
      JSON.stringify({ error: "Too many requests, please retry shortly" }),
    );
    return true;
  }

  return false;
}

// Compared against when a sign-in names an account that doesn't exist, so the
// response takes as long as a wrong password would and doesn't reveal which
// emails have accounts. Made once, on first use.
let dummyPasswordHash = null;
async function compareWithDummyHash(password) {
  if (!dummyPasswordHash) {
    dummyPasswordHash = await bcrypt.hash(crypto.randomBytes(16).toString("hex"), SALT_ROUNDS);
  }
  await bcrypt.compare(password, dummyPasswordHash);
  return false;
}

function buildSessionCookie(token) {
  const secure = process.env.NODE_ENV === "production" ? "; Secure" : "";
  return `session_token=${token}; HttpOnly; Path=/; Max-Age=${SESSION_MAX_AGE_SECONDS}; SameSite=Strict${secure}`;
}

function buildClearSessionCookie() {
  const secure = process.env.NODE_ENV === "production" ? "; Secure" : "";
  return `session_token=; HttpOnly; Path=/; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT; SameSite=Strict${secure}`;
}

function buildTwoFactorCookie(token) {
  const secure = process.env.NODE_ENV === "production" ? "; Secure" : "";
  return `two_factor_token=${token}; HttpOnly; Path=/; Max-Age=${TWO_FACTOR_COOKIE_MAX_AGE_SECONDS}; SameSite=Strict${secure}`;
}

function buildClearTwoFactorCookie() {
  const secure = process.env.NODE_ENV === "production" ? "; Secure" : "";
  return `two_factor_token=; HttpOnly; Path=/; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT; SameSite=Strict${secure}`;
}

function generateOtpCode() {
  const min = 10 ** (TWO_FACTOR_CODE_LENGTH - 1);
  const max = 10 ** TWO_FACTOR_CODE_LENGTH;
  return String(crypto.randomInt(min, max));
}

function getTwoFactorTokenFromRequest(req) {
  const cookies = helperController.parseCookies(req.headers.cookie);
  return String(cookies.two_factor_token || "").trim();
}

async function sendTwoFactorCode({ recipient, code }) {
  const recipientEmail = String(recipient || "").trim();
  const isLikelyEmail = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(recipientEmail);
  if (!isLikelyEmail) {
    throw new Error("2FA recipient is not a valid email address");
  }

  const preferSes = String(process.env.TWO_FACTOR_DELIVERY_PROVIDER || "ses")
    .trim()
    .toLowerCase();

  if (preferSes === "ses") {
    try {
      await sendTwoFactorEmail({
        toEmail: recipientEmail,
        code,
        ttlMinutes: Math.round(TWO_FACTOR_TTL_MS / 60000),
      });
    } catch (error) {
      if (process.env.NODE_ENV === "production") {
        throw error;
      }

      console.warn(
        `[2fa] SES delivery failed in non-production; falling back to console output: ${error.message}`,
      );
      console.info(`[2fa] verification code for ${recipientEmail}: ${code}`);
    }
    return;
  }

  const webhookUrl = String(
    process.env.TWO_FACTOR_DELIVERY_WEBHOOK_URL ||
    process.env.EMAIL_DELIVERY_WEBHOOK_URL ||
    "",
  ).trim();

  if (webhookUrl) {
    const response = await fetch(webhookUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        type: "two_factor_code",
        recipient,
        code,
      }),
    });

    if (!response.ok) {
      throw new Error("Failed to deliver verification code");
    }

    return;
  }

  if (process.env.NODE_ENV === "production") {
    throw new Error("Two-factor delivery is not configured");
  }

  console.info(`[2fa] verification code for ${recipientEmail}: ${code}`);
}

function normalizeState(value) {
  return String(value || "").trim();
}

async function resolveState(input) {
  const stateInput = normalizeState(input);
  if (!stateInput) {
    return null;
  }

  return db
    .prepare(
      "SELECT id, name, abbreviation FROM states WHERE LOWER(name) = LOWER(?) OR UPPER(abbreviation) = UPPER(?) LIMIT 1",
    )
    .get(stateInput, stateInput);
}

function generateTemporaryPassword(length = 16) {
  const targetLength = Math.max(length, 12);
  let output = "";

  while (output.length < targetLength) {
    output += crypto
      .randomBytes(targetLength)
      .toString("base64")
      .replace(/[^a-zA-Z0-9]/g, "");
  }

  return output.slice(0, targetLength);
}

async function requestAccountAccess(req, res) {
  if (checkRateLimit(req, "request-account-access", 10, res)) {
    return;
  }

  try {
    const { fullName, name, email, county, state, notes } =
      await helperController.parseJsonBody(req, MAX_JSON_BYTES);

    const requestorName = String(fullName || name || "").trim();
    const requestorEmail = String(email || "")
      .trim()
      .toLowerCase();
    const selectedCounty = normalizeCounty(county);
    const selectedState = await resolveState(state);
    const requestNotes = String(notes || "").trim();

    if (!requestorName || !requestorEmail || !selectedCounty || !state) {
      res.statusCode = 400;
      res.setHeader("Content-Type", "application/json");
      res.end(
        JSON.stringify({
          error: "Name, email, county, and state are required",
        }),
      );
      return;
    }

    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(requestorEmail)) {
      res.statusCode = 400;
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ error: "Please provide a valid email" }));
      return;
    }

    if (!isCountyFormatValid(selectedCounty)) {
      res.statusCode = 400;
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ error: "Please enter a valid county name" }));
      return;
    }

    if (!selectedState) {
      res.statusCode = 400;
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ error: "Please select a valid state" }));
      return;
    }

    const existingPending = await db
      .prepare(
        `SELECT id
         FROM account_creation_requests
         WHERE LOWER(email) = LOWER(?)
           AND county = ?
           AND state_id = ?
           AND status = 'pending'
         LIMIT 1`,
      )
      .get(requestorEmail, selectedCounty, selectedState.id);

    if (existingPending) {
      res.statusCode = 409;
      res.setHeader("Content-Type", "application/json");
      res.end(
        JSON.stringify({
          error: "An account request is already pending for this county/email",
        }),
      );
      return;
    }

    const existingAccount = await db
      .prepare("SELECT id FROM accounts WHERE LOWER(username) = LOWER(?) LIMIT 1")
      .get(requestorEmail);
    if (existingAccount) {
      res.statusCode = 409;
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ error: "An account already exists for this email" }));
      return;
    }

    await db.prepare(
      `INSERT INTO account_creation_requests (
        full_name, email, county, state_id, notes, status, created_at
      ) VALUES (?, ?, ?, ?, ?, 'pending', ?)`,
    ).run(
      requestorName,
      requestorEmail,
      selectedCounty,
      selectedState.id,
      requestNotes || null,
      Date.now(),
    );

    res.statusCode = 201;
    res.setHeader("Content-Type", "application/json");
    res.end(
      JSON.stringify({
        message:
          "Account request submitted. Your county request is now pending review.",
      }),
    );
  } catch (error) {
    helperController.sendRequestError(res, error);
  }
}

async function createAccount(req, res) {
  if (checkRateLimit(req, "signup", SIGNUP_RATE_LIMIT, res)) {
    return;
  }

  res.statusCode = 403;
  res.setHeader("Content-Type", "application/json");
  res.end(
    JSON.stringify({
      error:
        "Direct signup is disabled. Request county access through the contact page for admin approval.",
    }),
  );
}

async function deleteAccount(req, res) {
  if (checkRateLimit(req, "delete-account", DELETE_RATE_LIMIT, res)) {
    return;
  }

  const authUser = await helperController.getAuthenticatedUser(req, {
    includeState: true,
    cleanupExpired: true,
  });
  if (!authUser) {
    res.statusCode = 401;
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ error: "You must be signed in" }));
    return;
  }

  try {
    const { username, password } = await helperController.parseJsonBody(
      req,
      MAX_JSON_BYTES,
    );

    if (!password) {
      res.statusCode = 400;
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ error: "Password is required" }));
      return;
    }

    if (username && username !== authUser.username) {
      res.statusCode = 403;
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ error: "Forbidden" }));
      return;
    }

    const existing = await db
      .prepare("SELECT * FROM accounts WHERE id = ?")
      .get(authUser.id);
    if (!existing) {
      res.statusCode = 404;
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ error: "Account not found" }));
      return;
    }

    const validPassword = await bcrypt.compare(
      password,
      existing.password_hash,
    );
    if (!validPassword) {
      res.statusCode = 401;
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ error: "Invalid password" }));
      return;
    }

    await db.prepare("DELETE FROM sessions WHERE user_id = ?").run(existing.id);
    await db.prepare("DELETE FROM accounts WHERE id = ?").run(existing.id);

    res.setHeader("Set-Cookie", buildClearSessionCookie());
    res.statusCode = 200;
    res.setHeader("Content-Type", "application/json");
    res.end(
      JSON.stringify({ message: `Account deleted for ${existing.username}` }),
    );
  } catch (error) {
    helperController.sendRequestError(res, error);
  }
}

async function login(req, res) {
  if (checkRateLimit(req, "login", LOGIN_RATE_LIMIT, res)) {
    return;
  }

  try {
    const { username, password } = await helperController.parseJsonBody(
      req,
      MAX_JSON_BYTES,
    );

    const normalizedUsername = String(username || "").trim();
    const normalizedPassword = String(password || "");

    if (!normalizedUsername || !normalizedPassword) {
      res.statusCode = 400;
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ error: "Username and password are required" }));
      return;
    }

    const account = await db
      .prepare(
        `SELECT *
         FROM accounts
         WHERE username = ?
            OR LOWER(username) = LOWER(?)
         LIMIT 1`,
      )
      .get(normalizedUsername, normalizedUsername);
    if (!account) {
      await compareWithDummyHash(normalizedPassword);
      res.statusCode = 401;
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ error: "Invalid credentials" }));
      return;
    }

    const validPassword = await bcrypt.compare(
      normalizedPassword,
      account.password_hash,
    );
    if (!validPassword) {
      res.statusCode = 401;
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ error: "Invalid credentials" }));
      return;
    }

    if (!account.approved) {
      res.statusCode = 403;
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ error: "Your account is pending approval" }));
      return;
    }

    const twoFactorToken = crypto.randomBytes(48).toString("hex");
    const challengeTokenHash = helperController.hashToken(twoFactorToken);
    // Accounts with an authenticator app use it instead of an emailed code,
    // so someone who gets into the mailbox can't complete the sign-in.
    const method = account.totp_enabled_at ? "totp" : "email";
    const code = method === "email" ? generateOtpCode() : null;
    const now = Date.now();
    const expiresAt = now + TWO_FACTOR_TTL_MS;

    await db.prepare(
      "DELETE FROM account_2fa_challenges WHERE user_id = ? OR expires_at <= ?",
    ).run(account.id, now);

    await db.prepare(
      `INSERT INTO account_2fa_challenges (
        user_id, challenge_token_hash, otp_hash, expires_at, attempt_count,
        max_attempts, last_sent_at, created_at, consumed_at, method
      ) VALUES (?, ?, ?, ?, 0, ?, ?, ?, NULL, ?)`,
    ).run(
      account.id,
      challengeTokenHash,
      // The app's code is checked against the stored secret, so an app
      // challenge has no code hash.
      code ? helperController.hashToken(code) : "",
      expiresAt,
      TWO_FACTOR_MAX_ATTEMPTS,
      now,
      now,
      method,
    );

    if (code) {
      await sendTwoFactorCode({ recipient: account.username, code });
    }

    res.setHeader("Set-Cookie", buildTwoFactorCookie(twoFactorToken));
    res.statusCode = 200;
    res.setHeader("Content-Type", "application/json");
    res.end(
      JSON.stringify({
        message:
          method === "totp"
            ? "Enter the code from your authenticator app to sign in."
            : "Verification code sent. Complete 2FA to sign in.",
        requiresTwoFactor: true,
        twoFactorMethod: method,
      }),
    );
  } catch (error) {
    helperController.sendRequestError(res, error);
  }
}

// Check an authenticator-app code for a sign-in challenge. The time step is
// recorded with a conditional UPDATE, so a code (or an older one) can only
// ever be used once, even by two requests racing each other.
async function acceptTotpCode(challenge, candidateCode) {
  if (!challenge.totp_secret_enc) return false;
  let secret;
  try {
    secret = totp.decryptSecret(challenge.totp_secret_enc, challenge.user_id);
  } catch (error) {
    console.error("[2fa] could not decrypt authenticator secret:", error.message);
    return false;
  }
  const step = totp.verifyCode(secret, candidateCode, {
    lastUsedStep: challenge.totp_last_step,
  });
  if (step === null) return false;
  const claimed = await db
    .prepare(
      `UPDATE accounts SET totp_last_step = ?
        WHERE id = ? AND (totp_last_step IS NULL OR totp_last_step < ?)`,
    )
    .run(step, challenge.user_id, step);
  return Number(claimed?.changes) === 1;
}

async function verifyTwoFactor(req, res) {
  if (checkRateLimit(req, "two-factor-verify", 30, res)) {
    return;
  }

  const twoFactorToken = getTwoFactorTokenFromRequest(req);
  if (!twoFactorToken) {
    res.statusCode = 401;
    res.setHeader("Content-Type", "application/json");
    res.setHeader("Set-Cookie", buildClearTwoFactorCookie());
    res.end(JSON.stringify({ error: "2FA challenge is missing or expired" }));
    return;
  }

  try {
    const { code } = await helperController.parseJsonBody(req, MAX_JSON_BYTES);
    const candidateCode = String(code || "").trim();

    if (!/^\d{6}$/.test(candidateCode)) {
      res.statusCode = 400;
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ error: "A valid 6-digit code is required" }));
      return;
    }

    const now = Date.now();
    const challengeTokenHash = helperController.hashToken(twoFactorToken);
    const challenge = await db
      .prepare(
        `SELECT c.*, a.username, a.must_change_password, a.is_admin,
                a.totp_secret_enc, a.totp_last_step
         FROM account_2fa_challenges c
         JOIN accounts a ON a.id = c.user_id
         WHERE c.challenge_token_hash = ?
         LIMIT 1`,
      )
      .get(challengeTokenHash);

    if (!challenge || challenge.consumed_at || challenge.expires_at <= now) {
      await db.prepare(
        "DELETE FROM account_2fa_challenges WHERE challenge_token_hash = ? OR expires_at <= ?",
      ).run(challengeTokenHash, now);
      res.statusCode = 401;
      res.setHeader("Content-Type", "application/json");
      res.setHeader("Set-Cookie", buildClearTwoFactorCookie());
      res.end(JSON.stringify({ error: "2FA challenge is missing or expired" }));
      return;
    }

    if (challenge.attempt_count >= challenge.max_attempts) {
      await db.prepare(
        "UPDATE account_2fa_challenges SET consumed_at = ? WHERE id = ?",
      ).run(now, challenge.id);
      res.statusCode = 429;
      res.setHeader("Content-Type", "application/json");
      res.setHeader("Set-Cookie", buildClearTwoFactorCookie());
      res.end(JSON.stringify({ error: "Too many invalid code attempts" }));
      return;
    }

    let codeAccepted = false;
    if (challenge.method === "totp") {
      codeAccepted = await acceptTotpCode(challenge, candidateCode);
    } else {
      codeAccepted =
        Boolean(challenge.otp_hash) &&
        helperController.hashToken(candidateCode) === challenge.otp_hash;
    }
    if (!codeAccepted) {
      const nextAttempts = challenge.attempt_count + 1;
      await db.prepare(
        "UPDATE account_2fa_challenges SET attempt_count = ? WHERE id = ?",
      ).run(nextAttempts, challenge.id);

      if (nextAttempts >= challenge.max_attempts) {
        await db.prepare(
          "UPDATE account_2fa_challenges SET consumed_at = ? WHERE id = ?",
        ).run(now, challenge.id);
        res.statusCode = 429;
        res.setHeader("Content-Type", "application/json");
        res.setHeader("Set-Cookie", buildClearTwoFactorCookie());
        res.end(JSON.stringify({ error: "Too many invalid code attempts" }));
        return;
      }

      res.statusCode = 401;
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ error: "Invalid verification code" }));
      return;
    }

    await db.prepare(
      "UPDATE account_2fa_challenges SET consumed_at = ? WHERE id = ?",
    ).run(now, challenge.id);

    const sessionToken = crypto.randomBytes(64).toString("hex");
    const tokenHash = helperController.hashToken(sessionToken);
    const sessionExpiresAt = now + SESSION_MAX_AGE_MS;

    await db.prepare(
      "INSERT INTO sessions (user_id, token, expires_at, created_at, mfa_method) VALUES (?, ?, ?, ?, ?)",
    ).run(challenge.user_id, tokenHash, sessionExpiresAt, now, challenge.method || "email");

    if (challenge.is_admin) {
      void recordAdminSignIn({
        accountId: challenge.user_id,
        username: challenge.username,
        ip: getClientIp(req),
        userAgent: req.headers["user-agent"],
      });
    }

    res.setHeader("Set-Cookie", [
      buildSessionCookie(sessionToken),
      buildClearTwoFactorCookie(),
    ]);
    res.statusCode = 200;
    res.setHeader("Content-Type", "application/json");
    res.end(
      JSON.stringify({
        message: `Login successful for ${challenge.username}`,
        requiresPasswordChange: Boolean(challenge.must_change_password),
      }),
    );
  } catch (error) {
    helperController.sendRequestError(res, error);
  }
}

async function changePassword(req, res) {
  if (checkRateLimit(req, "change-password", CHANGE_PASSWORD_RATE_LIMIT, res)) {
    return;
  }

  const authUser = await helperController.getAuthenticatedUser(req, {
    includeState: true,
    cleanupExpired: true,
  });
  if (!authUser) {
    res.statusCode = 401;
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ error: "You must be signed in" }));
    return;
  }

  try {
    const { currentPassword, newPassword } = await helperController.parseJsonBody(
      req,
      MAX_JSON_BYTES,
    );

    const current = String(currentPassword || "");
    const next = String(newPassword || "");

    if (!current || !next) {
      res.statusCode = 400;
      res.setHeader("Content-Type", "application/json");
      res.end(
        JSON.stringify({ error: "Current password and new password are required" }),
      );
      return;
    }

    if (next.length < 10) {
      res.statusCode = 400;
      res.setHeader("Content-Type", "application/json");
      res.end(
        JSON.stringify({ error: "New password must be at least 10 characters" }),
      );
      return;
    }

    const account = await db
      .prepare("SELECT id, password_hash FROM accounts WHERE id = ? LIMIT 1")
      .get(authUser.id);
    if (!account) {
      res.statusCode = 404;
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ error: "Account not found" }));
      return;
    }

    const validCurrentPassword = await bcrypt.compare(current, account.password_hash);
    if (!validCurrentPassword) {
      res.statusCode = 401;
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ error: "Current password is incorrect" }));
      return;
    }

    const sameAsCurrent = await bcrypt.compare(next, account.password_hash);
    if (sameAsCurrent) {
      res.statusCode = 400;
      res.setHeader("Content-Type", "application/json");
      res.end(
        JSON.stringify({
          error: "New password must be different from your current password",
        }),
      );
      return;
    }

    const hashedPassword = await bcrypt.hash(next, SALT_ROUNDS);
    await db.prepare(
      "UPDATE accounts SET password_hash = ?, must_change_password = FALSE WHERE id = ?",
    ).run(hashedPassword, authUser.id);

    await db.prepare("UPDATE sessions SET expires_at = ? WHERE user_id = ?").run(
      Date.now() + SESSION_MAX_AGE_MS,
      authUser.id,
    );

    res.statusCode = 200;
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ message: "Password updated successfully" }));
  } catch (error) {
    helperController.sendRequestError(res, error);
  }
}

async function requestPasswordReset(req, res) {
  if (
    checkRateLimit(req, "forgot-password", FORGOT_PASSWORD_RATE_LIMIT, res)
  ) {
    return;
  }

  const genericMessage =
    "If this email exists, a password reset link has been sent.";
  const isProduction = process.env.NODE_ENV === "production";

  try {
    const { email } = await helperController.parseJsonBody(req, MAX_JSON_BYTES);
    const normalizedEmail = String(email || "")
      .trim()
      .toLowerCase();

    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizedEmail)) {
      res.statusCode = 200;
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ message: genericMessage }));
      return;
    }

    const now = Date.now();
    await db.prepare(
      "DELETE FROM account_password_reset_tokens WHERE expires_at <= ?",
    ).run(now);

    const account = await db
      .prepare(
        `SELECT id, username
         FROM accounts
         WHERE approved = TRUE AND LOWER(username) = LOWER(?)
         LIMIT 1`,
      )
      .get(normalizedEmail);

    let developmentResetUrl = null;

    if (account) {
      const resetToken = crypto.randomBytes(48).toString("hex");
      const resetTokenHash = helperController.hashToken(resetToken);
      const expiresAt = now + PASSWORD_RESET_TTL_MS;

      await db.prepare(
        "DELETE FROM account_password_reset_tokens WHERE user_id = ? AND consumed_at IS NULL",
      ).run(account.id);

      await db.prepare(
        `INSERT INTO account_password_reset_tokens (
          user_id, reset_token_hash, expires_at, created_at, consumed_at
        ) VALUES (?, ?, ?, ?, NULL)`,
      ).run(account.id, resetTokenHash, expiresAt, now);

      const frontendBaseUrl = String(
        process.env.FRONTEND_BASE_URL || "http://localhost:3000",
      )
        .trim()
        .replace(/\/$/, "");
      const resetUrl = `${frontendBaseUrl}/account/reset-password?token=${encodeURIComponent(resetToken)}`;
      if (!isProduction) {
        developmentResetUrl = resetUrl;
      }

      try {
        await sendPasswordResetEmail({
          toEmail: account.username,
          resetUrl,
          ttlMinutes: Math.round(PASSWORD_RESET_TTL_MS / 60000),
        });
      } catch (error) {
        if (isProduction) {
          throw error;
        }

        console.warn(
          `[password-reset] email delivery failed in non-production: ${error.message}`,
        );
        console.info(`[password-reset] reset link for ${account.username}: ${resetUrl}`);
      }
    }

    const responseBody = { message: genericMessage };
    if (!isProduction && developmentResetUrl) {
      responseBody.resetUrl = developmentResetUrl;
    }

    res.statusCode = 200;
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify(responseBody));
  } catch (error) {
    helperController.sendRequestError(res, error);
  }
}

async function resetPasswordWithToken(req, res) {
  if (
    checkRateLimit(req, "reset-password", RESET_PASSWORD_RATE_LIMIT, res)
  ) {
    return;
  }

  try {
    const { token, newPassword } = await helperController.parseJsonBody(
      req,
      MAX_JSON_BYTES,
    );

    const candidateToken = String(token || "").trim();
    const nextPassword = String(newPassword || "");

    if (!candidateToken || !nextPassword) {
      res.statusCode = 400;
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ error: "Token and new password are required" }));
      return;
    }

    if (nextPassword.length < 10) {
      res.statusCode = 400;
      res.setHeader("Content-Type", "application/json");
      res.end(
        JSON.stringify({ error: "New password must be at least 10 characters" }),
      );
      return;
    }

    const now = Date.now();
    const tokenHash = helperController.hashToken(candidateToken);
    const resetRecord = await db
      .prepare(
        `SELECT r.id, r.user_id, a.password_hash
         FROM account_password_reset_tokens r
         JOIN accounts a ON a.id = r.user_id
         WHERE r.reset_token_hash = ?
           AND r.consumed_at IS NULL
           AND r.expires_at > ?
         LIMIT 1`,
      )
      .get(tokenHash, now);

    if (!resetRecord) {
      res.statusCode = 400;
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ error: "Reset link is invalid or expired" }));
      return;
    }

    const sameAsCurrent = await bcrypt.compare(
      nextPassword,
      resetRecord.password_hash,
    );
    if (sameAsCurrent) {
      res.statusCode = 400;
      res.setHeader("Content-Type", "application/json");
      res.end(
        JSON.stringify({
          error: "New password must be different from your current password",
        }),
      );
      return;
    }

    const hashedPassword = await bcrypt.hash(nextPassword, SALT_ROUNDS);
    await db.prepare(
      "UPDATE accounts SET password_hash = ?, must_change_password = FALSE WHERE id = ?",
    ).run(hashedPassword, resetRecord.user_id);

    await db.prepare(
      "UPDATE account_password_reset_tokens SET consumed_at = ? WHERE id = ?",
    ).run(now, resetRecord.id);

    await db.prepare("DELETE FROM sessions WHERE user_id = ?").run(
      resetRecord.user_id,
    );

    res.statusCode = 200;
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ message: "Password reset successful" }));
  } catch (error) {
    helperController.sendRequestError(res, error);
  }
}

async function resendTwoFactor(req, res) {
  if (checkRateLimit(req, "two-factor-resend", 10, res)) {
    return;
  }

  const twoFactorToken = getTwoFactorTokenFromRequest(req);
  if (!twoFactorToken) {
    res.statusCode = 401;
    res.setHeader("Content-Type", "application/json");
    res.setHeader("Set-Cookie", buildClearTwoFactorCookie());
    res.end(JSON.stringify({ error: "2FA challenge is missing or expired" }));
    return;
  }

  try {
    const now = Date.now();
    const challengeTokenHash = helperController.hashToken(twoFactorToken);
    const challenge = await db
      .prepare(
        `SELECT c.*, a.username
         FROM account_2fa_challenges c
         JOIN accounts a ON a.id = c.user_id
         WHERE c.challenge_token_hash = ?
         LIMIT 1`,
      )
      .get(challengeTokenHash);

    if (!challenge || challenge.consumed_at || challenge.expires_at <= now) {
      await db.prepare(
        "DELETE FROM account_2fa_challenges WHERE challenge_token_hash = ? OR expires_at <= ?",
      ).run(challengeTokenHash, now);
      res.statusCode = 401;
      res.setHeader("Content-Type", "application/json");
      res.setHeader("Set-Cookie", buildClearTwoFactorCookie());
      res.end(JSON.stringify({ error: "2FA challenge is missing or expired" }));
      return;
    }

    if (challenge.attempt_count >= challenge.max_attempts) {
      res.statusCode = 429;
      res.setHeader("Content-Type", "application/json");
      res.setHeader("Set-Cookie", buildClearTwoFactorCookie());
      res.end(JSON.stringify({ error: "Too many invalid code attempts" }));
      return;
    }

    if (challenge.method === "totp") {
      res.statusCode = 400;
      res.setHeader("Content-Type", "application/json");
      res.end(
        JSON.stringify({
          error: "This sign-in uses your authenticator app, so there is no code to resend.",
        }),
      );
      return;
    }

    const elapsedMs = now - Number(challenge.last_sent_at || 0);
    if (elapsedMs < TWO_FACTOR_RESEND_COOLDOWN_MS) {
      const retryAfterSeconds = Math.ceil(
        (TWO_FACTOR_RESEND_COOLDOWN_MS - elapsedMs) / 1000,
      );
      res.statusCode = 429;
      res.setHeader("Content-Type", "application/json");
      res.setHeader("Retry-After", retryAfterSeconds);
      res.end(
        JSON.stringify({
          error: "Please wait before requesting another code",
          retryAfterSeconds,
        }),
      );
      return;
    }

    const code = generateOtpCode();
    await db.prepare(
      `UPDATE account_2fa_challenges
       SET otp_hash = ?, expires_at = ?, attempt_count = 0, last_sent_at = ?
       WHERE id = ?`,
    ).run(helperController.hashToken(code), now + TWO_FACTOR_TTL_MS, now, challenge.id);

    await sendTwoFactorCode({ recipient: challenge.username, code });

    res.statusCode = 200;
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ message: "A new verification code was sent" }));
  } catch (error) {
    helperController.sendRequestError(res, error, "Unable to resend verification code");
  }
}

async function getSession(req, res) {
  const authUser = await helperController.getAuthenticatedUser(req, {
    includeState: true,
    cleanupExpired: true,
  });
  if (!authUser) {
    res.statusCode = 401;
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ authenticated: false }));
    return;
  }

  res.statusCode = 200;
  res.setHeader("Content-Type", "application/json");
  res.end(
    JSON.stringify({
      authenticated: true,
      user: {
        id: authUser.id,
        username: authUser.username,
        county: authUser.county,
        isAdmin: Boolean(authUser.is_admin),
        mustChangePassword: Boolean(authUser.must_change_password),
        state: {
          name: authUser.state_name,
          abbreviation: authUser.state_abbreviation,
        },
      },
    }),
  );
}

async function getAccount(req, res) {
  const authUser = await helperController.getAuthenticatedUser(req, {
    includeState: true,
    cleanupExpired: true,
  });
  if (!authUser) {
    res.statusCode = 401;
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ error: "You must be signed in" }));
    return;
  }

  res.statusCode = 200;
  res.setHeader("Content-Type", "application/json");
  res.end(
    JSON.stringify({
      account: authUser.username,
      county: authUser.county,
      mustChangePassword: Boolean(authUser.must_change_password),
      state: {
        name: authUser.state_name,
        abbreviation: authUser.state_abbreviation,
      },
    }),
  );
}

async function getCounties(req, res) {
  try {
    const requestUrl = new URL(req.url, "http://localhost");
    const counties = await getRegisteredCounties(
      requestUrl.searchParams.get("state"),
    );
    res.statusCode = 200;
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ counties }));
  } catch {
    res.statusCode = 500;
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ error: "Failed to load counties" }));
  }
}

async function getStates(req, res) {
  try {
    const states = await getRegisteredStates();
    res.statusCode = 200;
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ states }));
  } catch {
    res.statusCode = 500;
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ error: "Failed to load states" }));
  }
}

// Move an account to another county. Its API keys are revoked so a key issued
// for the old county can't come back to life if the account later moves back.
async function reassignAccountCounty(accountId, county, stateId) {
  await db.transaction(async (tx) => {
    await tx.run("UPDATE accounts SET county = ?, state_id = ? WHERE id = ?", [
      county,
      stateId,
      accountId,
    ]);
    await tx.run(
      "UPDATE county_api_keys SET revoked = TRUE WHERE account_id = ? AND revoked = FALSE",
      [accountId],
    );
  });
}

async function updateAccount(req, res) {
  if (checkRateLimit(req, "update-account", UPDATE_RATE_LIMIT, res)) {
    return;
  }

  const authUser = await helperController.getAuthenticatedUser(req, {
    includeState: true,
    cleanupExpired: true,
  });
  if (!authUser) {
    res.statusCode = 401;
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ error: "You must be signed in" }));
    return;
  }

  try {
    const { county, state } = await helperController.parseJsonBody(
      req,
      MAX_JSON_BYTES,
    );
    const selectedCounty = normalizeCounty(county);
    const resolvedState = await resolveState(state);

    if (!selectedCounty || !state) {
      res.statusCode = 400;
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ error: "County and state are required" }));
      return;
    }

    if (!isCountyFormatValid(selectedCounty)) {
      res.statusCode = 400;
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ error: "Please enter a valid county name" }));
      return;
    }

    if (!resolvedState) {
      res.statusCode = 400;
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ error: "Please select a valid state" }));
      return;
    }

    // An account's county decides whose documents it can upload, delete and
    // sync, so users can't move themselves; an admin reassigns them instead
    // (PATCH /admin/accounts/county).
    const isChange =
      selectedCounty.toLowerCase() !== normalizeCounty(authUser.county).toLowerCase() ||
      String(resolvedState.abbreviation).toUpperCase() !==
        String(authUser.state_abbreviation || "").toUpperCase();
    if (isChange && !authUser.is_admin) {
      res.statusCode = 403;
      res.setHeader("Content-Type", "application/json");
      res.end(
        JSON.stringify({
          error:
            "Your county and state can only be changed by a CountyWyde administrator. Please contact support.",
        }),
      );
      return;
    }

    if (isChange) {
      await reassignAccountCounty(authUser.id, selectedCounty, resolvedState.id);
    }

    await db
      .prepare("UPDATE sessions SET expires_at = ? WHERE user_id = ?")
      .run(Date.now() + SESSION_MAX_AGE_MS, authUser.id);

    res.statusCode = 200;
    res.setHeader("Content-Type", "application/json");
    res.end(
      JSON.stringify({
        message: `Account updated for ${authUser.username}`,
        county: selectedCounty,
        state: {
          name: resolvedState.name,
          abbreviation: resolvedState.abbreviation,
        },
      }),
    );
  } catch (error) {
    helperController.sendRequestError(res, error);
  }
}

// GET /admin/accounts?q=  — find accounts by email or county (admin only).
async function adminSearchAccounts(req, res) {
  const admin = await requireAdmin(req, res);
  if (!admin) return;

  try {
    const query = String(
      new URL(req.url, "http://localhost").searchParams.get("q") || "",
    )
      .trim()
      .slice(0, 100);
    if (query.length < 2) {
      res.statusCode = 400;
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ error: "Enter at least 2 characters to search" }));
      return;
    }

    const pattern = `%${query.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`;
    const rows = await db
      .prepare(
        `SELECT a.id, a.username, a.county, a.approved, a.is_admin,
                st.name AS state_name, st.abbreviation AS state_abbreviation
           FROM accounts a
           LEFT JOIN states st ON st.id = a.state_id
          WHERE a.username ILIKE ? OR a.county ILIKE ?
          ORDER BY a.username ASC
          LIMIT 25`,
      )
      .all(pattern, pattern);

    res.statusCode = 200;
    res.setHeader("Content-Type", "application/json");
    res.end(
      JSON.stringify({
        accounts: rows.map((row) => ({
          id: row.id,
          username: row.username,
          county: row.county,
          approved: Boolean(row.approved),
          isAdmin: Boolean(row.is_admin),
          stateName: row.state_name || null,
          stateAbbreviation: row.state_abbreviation || null,
        })),
      }),
    );
  } catch {
    res.statusCode = 500;
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ error: "Failed to search accounts" }));
  }
}

// PATCH /admin/accounts/county  { id, county, state }
async function adminUpdateAccountCounty(req, res) {
  const admin = await requireAdmin(req, res);
  if (!admin) return;

  try {
    const { id, county, state } = await helperController.parseJsonBody(
      req,
      MAX_JSON_BYTES,
    );
    const selectedCounty = normalizeCounty(county);
    if (!id || !selectedCounty || !state) {
      res.statusCode = 400;
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ error: "id, county and state are required" }));
      return;
    }
    if (!isCountyFormatValid(selectedCounty)) {
      res.statusCode = 400;
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ error: "Please enter a valid county name" }));
      return;
    }
    const resolvedState = await resolveState(state);
    if (!resolvedState) {
      res.statusCode = 400;
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ error: "Please select a valid state" }));
      return;
    }

    const account = await db
      .prepare("SELECT id, username FROM accounts WHERE id = ?")
      .get(id);
    if (!account) {
      res.statusCode = 404;
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ error: "Account not found" }));
      return;
    }

    await reassignAccountCounty(account.id, selectedCounty, resolvedState.id);
    await logAdminAction(admin, req, "account.move_county", account.username, {
      accountId: account.id,
      county: selectedCounty,
      state: resolvedState.abbreviation,
    });

    res.statusCode = 200;
    res.setHeader("Content-Type", "application/json");
    res.end(
      JSON.stringify({
        message: `Moved ${account.username} to ${selectedCounty}, ${resolvedState.abbreviation}`,
        county: selectedCounty,
        state: { name: resolvedState.name, abbreviation: resolvedState.abbreviation },
      }),
    );
  } catch (error) {
    helperController.sendRequestError(res, error);
  }
}


async function getPendingAccounts(req, res) {
  const admin = await requireAdmin(req, res);
  if (!admin) return;
  try {
    const rows = await db
      .prepare(
        `SELECT a.id, a.username, a.county, st.name AS state_name, st.abbreviation AS state_abbreviation
             FROM accounts a
             JOIN states st ON st.id = a.state_id
             WHERE a.approved = FALSE
             ORDER BY a.id ASC`,
      )
      .all();
    res.statusCode = 200;
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ pending: rows }));
  } catch {
    res.statusCode = 500;
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ error: "Failed to load pending accounts" }));
  }
}

async function getPendingAccountRequests(req, res) {
  const admin = await requireAdmin(req, res);
  if (!admin) return;

  try {
    const rows = await db
      .prepare(
        `SELECT r.id, r.full_name, r.email, r.county, r.notes, r.created_at,
                st.name AS state_name, st.abbreviation AS state_abbreviation
         FROM account_creation_requests r
         JOIN states st ON st.id = r.state_id
         WHERE r.status = 'pending'
         ORDER BY r.created_at ASC`,
      )
      .all();

    res.statusCode = 200;
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ requests: rows }));
  } catch {
    res.statusCode = 500;
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ error: "Failed to load account requests" }));
  }
}

async function approveAccountRequest(req, res) {
  const admin = await requireAdmin(req, res);
  if (!admin) return;

  void (async () => {
    try {
      const { id, username, reviewNotes } = await helperController.parseJsonBody(
        req,
        MAX_JSON_BYTES,
      );
      if (!id) {
        res.statusCode = 400;
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ error: "Request id is required" }));
        return;
      }

      const request = await db
        .prepare(
          `SELECT id, email, county, state_id, status
           FROM account_creation_requests
           WHERE id = ?
           LIMIT 1`,
        )
        .get(id);

      if (!request || request.status !== "pending") {
        res.statusCode = 404;
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ error: "Pending request not found" }));
        return;
      }

      const normalizedUsername = String(username || request.email)
        .trim()
        .toLowerCase();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizedUsername)) {
        res.statusCode = 400;
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ error: "Username must be a valid email" }));
        return;
      }

      const existing = await db
        .prepare("SELECT id FROM accounts WHERE LOWER(username) = LOWER(?) LIMIT 1")
        .get(normalizedUsername);
      if (existing) {
        res.statusCode = 409;
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ error: "Username already exists" }));
        return;
      }

      const tempPassword = generateTemporaryPassword();
      const hashedPassword = await bcrypt.hash(tempPassword, SALT_ROUNDS);
      const now = Date.now();

      const account = await db
        .prepare(
          `INSERT INTO accounts (username, password_hash, county, state_id, approved, must_change_password)
           VALUES (?, ?, ?, ?, TRUE, TRUE)
           RETURNING id`,
        )
        .get(
          normalizedUsername,
          hashedPassword,
          request.county,
          request.state_id,
        );

      await db.prepare(
        `UPDATE account_creation_requests
         SET status = 'approved', account_id = ?, review_notes = ?, reviewed_at = ?
         WHERE id = ?`,
      ).run(
        account.id,
        String(reviewNotes || "").trim() || null,
        now,
        request.id,
      );
      await logAdminAction(admin, req, "account_request.approve", normalizedUsername, {
        requestId: request.id,
        accountId: account.id,
      });

      res.statusCode = 200;
      res.setHeader("Content-Type", "application/json");
      res.end(
        JSON.stringify({
          message: `Approved request for ${normalizedUsername}`,
          account: {
            id: account.id,
            username: normalizedUsername,
            temporaryPassword: tempPassword,
          },
        }),
      );
    } catch (error) {
      helperController.sendRequestError(res, error);
    }
  })();
}

async function rejectAccountRequest(req, res) {
  const admin = await requireAdmin(req, res);
  if (!admin) return;

  void (async () => {
    try {
      const { id, reviewNotes } = await helperController.parseJsonBody(
        req,
        MAX_JSON_BYTES,
      );
      if (!id) {
        res.statusCode = 400;
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ error: "Request id is required" }));
        return;
      }

      const request = await db
        .prepare(
          "SELECT id, status FROM account_creation_requests WHERE id = ? LIMIT 1",
        )
        .get(id);
      if (!request || request.status !== "pending") {
        res.statusCode = 404;
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ error: "Pending request not found" }));
        return;
      }

      await db.prepare(
        `UPDATE account_creation_requests
         SET status = 'denied', review_notes = ?, reviewed_at = ?
         WHERE id = ?`,
      ).run(String(reviewNotes || "").trim() || null, Date.now(), request.id);
      await logAdminAction(admin, req, "account_request.deny", null, { requestId: request.id });

      res.statusCode = 200;
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ message: "Account request denied" }));
    } catch (error) {
      helperController.sendRequestError(res, error);
    }
  })();
}

async function approveAccount(req, res) {
  const admin = await requireAdmin(req, res);
  if (!admin) return;
  let body = "";
  req.on("data", (chunk) => {
    body += chunk.toString();
  });
  req.on("end", async () => {
    try {
      const { id } = JSON.parse(body || "{}");
      if (!id) {
        res.statusCode = 400;
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ error: "Account id is required" }));
        return;
      }
      const account = await db
        .prepare("SELECT id, username, approved FROM accounts WHERE id = ?")
        .get(id);
      if (!account) {
        res.statusCode = 404;
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ error: "Account not found" }));
        return;
      }
      await db.prepare("UPDATE accounts SET approved = TRUE WHERE id = ?").run(id);
      await logAdminAction(admin, req, "account.approve", account.username, { accountId: account.id });
      res.statusCode = 200;
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ message: `Approved ${account.username}` }));
    } catch {
      res.statusCode = 400;
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ error: "Invalid JSON body" }));
    }
  });
}

async function rejectAccount(req, res) {
  const admin = await requireAdmin(req, res);
  if (!admin) return;
  let body = "";
  req.on("data", (chunk) => {
    body += chunk.toString();
  });
  req.on("end", async () => {
    try {
      const { id } = JSON.parse(body || "{}");
      if (!id) {
        res.statusCode = 400;
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ error: "Account id is required" }));
        return;
      }
      const account = await db
        .prepare(
          "SELECT id, username FROM accounts WHERE id = ? AND approved = FALSE",
        )
        .get(id);
      if (!account) {
        res.statusCode = 404;
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ error: "Pending account not found" }));
        return;
      }
      await db.prepare("DELETE FROM sessions WHERE user_id = ?").run(id);
      await db.prepare("DELETE FROM accounts WHERE id = ?").run(id);
      await logAdminAction(admin, req, "account.reject", account.username, { accountId: account.id });
      res.statusCode = 200;
      res.setHeader("Content-Type", "application/json");
      res.end(
        JSON.stringify({ message: `Rejected and removed ${account.username}` }),
      );
    } catch {
      res.statusCode = 400;
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ error: "Invalid JSON body" }));
    }
  });
}

async function getSecurityOverview(req, res) {
  const admin = await requireAdmin(req, res);
  if (!admin) return;

  try {
    const snapshot = await security.getSecuritySnapshot(200);
    res.statusCode = 200;
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify(snapshot));
  } catch {
    res.statusCode = 500;
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ error: "Failed to load security state" }));
  }
}

async function clearSecurityState(req, res) {
  const admin = await requireAdmin(req, res);
  if (!admin) return;

  try {
    const body = await helperController.parseJsonBody(req, MAX_JSON_BYTES);
    const ip = String(body.ip || "").trim();

    const cleared = ip
      ? await security.clearSecurityForIp(ip)
      : await security.clearAllSecurityState();
    await logAdminAction(admin, req, ip ? "security.clear_ip" : "security.clear_all", ip || null, null);

    res.statusCode = 200;
    res.setHeader("Content-Type", "application/json");
    res.end(
      JSON.stringify({ cleared, scope: ip ? "ip" : "all", ip: ip || null }),
    );
  } catch (error) {
    helperController.sendRequestError(res, error);
  }
}

// GET /admin/audit-log?limit=  — most recent admin actions, newest first.
async function getAdminAuditLog(req, res) {
  const admin = await requireAdmin(req, res);
  if (!admin) return;

  try {
    const requested = Number(new URL(req.url, "http://localhost").searchParams.get("limit"));
    const limit = Number.isInteger(requested) && requested > 0 ? Math.min(requested, 200) : 50;
    const rows = await db
      .prepare(
        `SELECT id, admin_username, via, action, target, details, ip, created_at
           FROM admin_audit_log
          ORDER BY created_at DESC, id DESC
          LIMIT ?`,
      )
      .all(limit);
    res.statusCode = 200;
    res.setHeader("Content-Type", "application/json");
    res.end(
      JSON.stringify({
        entries: rows.map((row) => ({
          id: Number(row.id),
          admin: row.admin_username,
          via: row.via,
          action: row.action,
          target: row.target,
          details: row.details ? JSON.parse(row.details) : null,
          ip: row.ip,
          createdAt: Number(row.created_at),
        })),
      }),
    );
  } catch {
    res.statusCode = 500;
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ error: "Failed to load audit log" }));
  }
}

// POST /account/logout  — end this browser's session.
async function logout(req, res) {
  const token = helperController.parseCookies(req.headers.cookie).session_token;
  if (token) {
    await db
      .prepare("DELETE FROM sessions WHERE token = ?")
      .run(helperController.hashToken(token));
  }
  res.setHeader("Set-Cookie", buildClearSessionCookie());
  res.statusCode = 200;
  res.setHeader("Content-Type", "application/json");
  res.end(JSON.stringify({ message: "Signed out" }));
}

module.exports = {
  logout,
  getAdminAuditLog,
  login,
  verifyTwoFactor,
  resendTwoFactor,
  requestAccountAccess,
  createAccount,
  deleteAccount,
  getAccount,
  getSession,
  getCounties,
  getStates,
  updateAccount,
  adminUpdateAccountCounty,
  adminSearchAccounts,
  changePassword,
  requestPasswordReset,
  resetPasswordWithToken,
  getPendingAccounts,
  approveAccount,
  rejectAccount,
  getPendingAccountRequests,
  approveAccountRequest,
  rejectAccountRequest,
  getSecurityOverview,
  clearSecurityState,
};
