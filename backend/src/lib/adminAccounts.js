// Granting, removing and creating admins: shared by the admin page
// (controllers/adminManagementControllers.js) and the command-line script
// (scripts/setAdmin.js), so both behave the same way.
const crypto = require("node:crypto");
const bcrypt = require("bcrypt");
const db = require("./db");

const SALT_ROUNDS = 12; // same as accountControllers.js
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function normalizeUsername(value) {
  return String(value || "").trim().toLowerCase();
}

function isValidEmail(value) {
  return EMAIL_PATTERN.test(value) && value.length <= 254;
}

function temporaryPassword(length = 20) {
  let output = "";
  while (output.length < length) {
    output += crypto.randomBytes(length).toString("base64").replace(/[^a-zA-Z0-9]/g, "");
  }
  return output.slice(0, length);
}

async function findAccount(username) {
  return (
    (await db
      .prepare("SELECT id, username, is_admin FROM accounts WHERE LOWER(username) = LOWER(?) LIMIT 1")
      .get(username)) || null
  );
}

// An admin-only account: approved, no county, and a one-time password that
// must be changed at first sign-in. Returns the password; it isn't stored.
async function createAdminOnlyAccount(username) {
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

// Removing admin rights also ends the account's sessions, so an open admin
// tab can't keep working until it happens to expire.
async function setAdminFlag(accountId, isAdmin) {
  await db.prepare("UPDATE accounts SET is_admin = ? WHERE id = ?").run(isAdmin, accountId);
  if (!isAdmin) {
    await db.prepare("DELETE FROM sessions WHERE user_id = ?").run(accountId);
  }
}

async function countAdmins() {
  const row = await db.prepare("SELECT COUNT(*) AS count FROM accounts WHERE is_admin = TRUE").get();
  return Number(row?.count || 0);
}

module.exports = {
  normalizeUsername,
  isValidEmail,
  temporaryPassword,
  findAccount,
  createAdminOnlyAccount,
  setAdminFlag,
  countAdmins,
};
