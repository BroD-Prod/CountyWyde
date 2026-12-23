// Authenticator-app codes (TOTP, RFC 6238: HMAC-SHA1, 6 digits, 30 seconds),
// the same scheme Google Authenticator, Microsoft Authenticator, 1Password
// and Authy use. Built on node:crypto only.
//
// Secrets are stored encrypted (AES-256-GCM) with TOTP_ENCRYPTION_KEY, so a
// copy of the database alone is not enough to generate an admin's codes.
// The account id is bound in as associated data: a ciphertext copied onto a
// different account will not decrypt.
const crypto = require("node:crypto");

const STEP_SECONDS = 30;
const DIGITS = 6;
const SECRET_BYTES = 20;
// Accept the previous and next 30-second window to allow for clock drift.
const DRIFT_STEPS = 1;
const ISSUER = "CountyWyde";
const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

function base32Encode(buffer) {
  let bits = 0;
  let value = 0;
  let output = "";
  for (const byte of buffer) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      output += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) output += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  return output;
}

function base32Decode(text) {
  const clean = String(text || "").toUpperCase().replace(/[\s=-]/g, "");
  let bits = 0;
  let value = 0;
  const bytes = [];
  for (const char of clean) {
    const index = BASE32_ALPHABET.indexOf(char);
    if (index === -1) throw new Error("Invalid base32 secret");
    value = (value << 5) | index;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(bytes);
}

function generateSecret() {
  return base32Encode(crypto.randomBytes(SECRET_BYTES));
}

function currentStep(nowMs = Date.now()) {
  return Math.floor(nowMs / 1000 / STEP_SECONDS);
}

function codeForStep(secret, step) {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const hmac = crypto.createHmac("sha1", base32Decode(secret)).update(counter).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  const binary = hmac.readUInt32BE(offset) & 0x7fffffff;
  return String(binary % 10 ** DIGITS).padStart(DIGITS, "0");
}

/**
 * Check a code against the secret. Returns the matching time step (to be
 * stored, so the same code can't be used twice) or null.
 * Steps at or below `lastUsedStep` are refused.
 */
function verifyCode(secret, code, { nowMs = Date.now(), lastUsedStep = null } = {}) {
  const candidate = String(code || "").trim();
  if (!/^\d{6}$/.test(candidate)) return null;
  const now = currentStep(nowMs);
  let matched = null;
  // Check every step in the window (no early exit) so timing doesn't reveal
  // which one matched.
  for (let step = now - DRIFT_STEPS; step <= now + DRIFT_STEPS; step += 1) {
    const expected = Buffer.from(codeForStep(secret, step));
    if (crypto.timingSafeEqual(expected, Buffer.from(candidate)) && matched === null) {
      matched = step;
    }
  }
  if (matched === null) return null;
  if (lastUsedStep !== null && lastUsedStep !== undefined && matched <= Number(lastUsedStep)) {
    return null;
  }
  return matched;
}

function otpauthUrl(secret, accountName) {
  // Issuer and account are encoded separately: some apps don't decode %3A.
  const label = `${encodeURIComponent(ISSUER)}:${encodeURIComponent(accountName)}`;
  const params = new URLSearchParams({
    secret,
    issuer: ISSUER,
    algorithm: "SHA1",
    digits: String(DIGITS),
    period: String(STEP_SECONDS),
  });
  return `otpauth://totp/${label}?${params.toString()}`;
}

function encryptionKey() {
  const raw = String(process.env.TOTP_ENCRYPTION_KEY || "").trim();
  let key = null;
  if (/^[0-9a-f]{64}$/i.test(raw)) key = Buffer.from(raw, "hex");
  else if (raw) {
    const decoded = Buffer.from(raw, "base64");
    if (decoded.length === 32) key = decoded;
  }
  if (!key) {
    const error = new Error(
      "TOTP_ENCRYPTION_KEY must be set to 32 random bytes (64 hex characters, e.g. `openssl rand -hex 32`)",
    );
    error.code = "totp_key_missing";
    throw error;
  }
  return key;
}

function encryptSecret(secret, accountId) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", encryptionKey(), iv);
  cipher.setAAD(Buffer.from(`account:${accountId}`));
  const ciphertext = Buffer.concat([cipher.update(secret, "utf8"), cipher.final()]);
  return `v1:${Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString("base64")}`;
}

function decryptSecret(stored, accountId) {
  const text = String(stored || "");
  if (!text.startsWith("v1:")) throw new Error("Unknown TOTP secret format");
  const raw = Buffer.from(text.slice(3), "base64");
  const decipher = crypto.createDecipheriv("aes-256-gcm", encryptionKey(), raw.subarray(0, 12));
  decipher.setAAD(Buffer.from(`account:${accountId}`));
  decipher.setAuthTag(raw.subarray(12, 28));
  return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString("utf8");
}

module.exports = {
  generateSecret,
  verifyCode,
  codeForStep,
  currentStep,
  otpauthUrl,
  encryptSecret,
  decryptSecret,
  base32Encode,
  base32Decode,
};
