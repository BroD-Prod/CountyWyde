// Tests for the admin gate (src/lib/adminAuth.js), the admin audit log, and
// sign-out. Run against a disposable database, e.g.:
//   DATABASE_URL=postgres://.../countywyde_test node --test test/adminAuth.test.js
require("dotenv").config();
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const crypto = require("node:crypto");
const { EventEmitter } = require("node:events");

process.env.GEMINI_API_KEY = "test";
process.env.MILVUS_ADDRESS = "";
delete process.env.ADMIN_KEY_ENABLED;
process.env.ADMIN_KEY = "break-glass-key-0123456789abcdef0123456789";
process.env.ADMIN_SESSION_MAX_AGE_MINUTES = "240";

const emailPath = path.join(__dirname, "../src/lib/email.js");
require.cache[emailPath] = {
  id: emailPath,
  filename: emailPath,
  loaded: true,
  exports: { sendTwoFactorEmail: async () => {}, sendPasswordResetEmail: async () => {} },
};

const db = require("../src/lib/db");
const accounts = require("../src/controllers/accountControllers");
const embedOrigins = require("../src/controllers/embedOriginsControllers");

const RUN = crypto.randomBytes(4).toString("hex");
const COUNTY = `Admintest${RUN.replace(/\d/g, "q")}`;
const FRONTEND = { origin: "http://localhost:3000" };

function makeReq({ headers = {}, body, url = "/", method = "GET" } = {}) {
  const req = new EventEmitter();
  req.headers = headers;
  req.url = url;
  req.method = method;
  req.socket = { remoteAddress: "203.0.113.7" };
  let emitted = false;
  req.on("newListener", (event) => {
    if (event !== "end" || emitted) return;
    emitted = true;
    setImmediate(() => {
      if (body !== undefined) req.emit("data", Buffer.from(JSON.stringify(body)));
      req.emit("end");
    });
  });
  return req;
}

async function call(handler, reqOptions) {
  let resolveDone;
  const done = new Promise((resolve) => {
    resolveDone = resolve;
  });
  const res = {
    statusCode: 200,
    headers: {},
    body: null,
    setHeader(name, value) {
      this.headers[name.toLowerCase()] = value;
    },
    end(data) {
      this.body = data ? JSON.parse(data) : null;
      resolveDone();
    },
  };
  await handler(makeReq(reqOptions), res);
  await done;
  return res;
}

// Admins get an authenticator app and an app-verified session by default,
// since admin tools now require both (see adminHardening.test.js).
async function createUser({
  admin = false,
  approved = true,
  mustChange = false,
  sessionAgeMs = 0,
  totp = admin,
} = {}) {
  const state = await db.prepare("SELECT id FROM states WHERE abbreviation = 'OH'").get();
  const username = `adm-${RUN}-${crypto.randomBytes(3).toString("hex")}@example.com`;
  const account = await db
    .prepare(
      `INSERT INTO accounts (username, password_hash, county, state_id, approved, is_admin, must_change_password)
       VALUES (?, 'x', ?, ?, ?, ?, ?) RETURNING id`,
    )
    .get(username, COUNTY, state.id, approved, admin, mustChange);
  const token = crypto.randomBytes(16).toString("hex");
  const createdAt = Date.now() - sessionAgeMs;
  await db
    .prepare("INSERT INTO sessions (user_id, token, expires_at, created_at, mfa_method) VALUES (?, ?, ?, ?, ?)")
    .run(
      account.id,
      crypto.createHash("sha256").update(token).digest("hex"),
      Date.now() + 3600000,
      createdAt,
      totp ? "totp" : "email",
    );
  if (totp) {
    await db.prepare("UPDATE accounts SET totp_enabled_at = ? WHERE id = ?").run(Date.now(), account.id);
  }
  return { id: account.id, username, cookie: `session_token=${token}` };
}

test.after(async () => {
  await db.ready;
  // admin_audit_log rows stay: the table is append-only (migration 008).
  await db.prepare("DELETE FROM account_creation_requests WHERE email LIKE ?").run(`req-${RUN}%`);
  await db.prepare("DELETE FROM embed_origins WHERE origin LIKE ?").run(`%${RUN}%`);
  await db.prepare("DELETE FROM accounts WHERE username LIKE ? OR username LIKE ?").run(`adm-${RUN}-%`, `req-${RUN}%`);
  await db.pool.end();
});

test("signed-out visitors and non-admins are refused", async () => {
  const anon = await call(accounts.getPendingAccounts, {});
  assert.equal(anon.statusCode, 401);
  assert.equal(anon.body.code, "admin_login_required");
  assert.equal(anon.headers["cache-control"], "no-store");

  const user = await createUser();
  const notAdmin = await call(accounts.getPendingAccounts, { headers: { cookie: user.cookie } });
  assert.equal(notAdmin.statusCode, 403);
  assert.equal(notAdmin.body.code, "not_admin");
});

test("a signed-in admin with a recent session gets in", async () => {
  const admin = await createUser({ admin: true });
  const res = await call(accounts.getPendingAccounts, { headers: { cookie: admin.cookie } });
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  assert.ok(Array.isArray(res.body.pending));
});

test("an old admin session must sign in again", async () => {
  const admin = await createUser({ admin: true, sessionAgeMs: 5 * 60 * 60 * 1000 });
  const res = await call(accounts.getPendingAccounts, { headers: { cookie: admin.cookie } });
  assert.equal(res.statusCode, 401);
  assert.equal(res.body.code, "admin_reauth_required");
});

test("an admin on a temporary password must change it first", async () => {
  const admin = await createUser({ admin: true, mustChange: true });
  const res = await call(accounts.getPendingAccounts, { headers: { cookie: admin.cookie } });
  assert.equal(res.statusCode, 403);
  assert.equal(res.body.code, "password_change_required");
});

test("admin changes need the CountyWyde Origin (CSRF guard)", async () => {
  const admin = await createUser({ admin: true });
  const pending = await createUser({ approved: false });

  for (const headers of [{ cookie: admin.cookie }, { cookie: admin.cookie, origin: "https://evil.example" }]) {
    const res = await call(accounts.approveAccount, { method: "PATCH", headers, body: { id: pending.id } });
    assert.equal(res.statusCode, 403);
    assert.equal(res.body.code, "bad_origin");
  }

  const ok = await call(accounts.approveAccount, {
    method: "PATCH",
    headers: { cookie: admin.cookie, ...FRONTEND },
    body: { id: pending.id },
  });
  assert.equal(ok.statusCode, 200, JSON.stringify(ok.body));
});

test("the shared ADMIN_KEY is off unless explicitly enabled, and never works from a browser", async () => {
  const key = process.env.ADMIN_KEY;
  const disabled = await call(accounts.getPendingAccounts, { headers: { "x-admin-key": key } });
  assert.equal(disabled.statusCode, 403);
  assert.equal(disabled.body.code, "admin_key_disabled");

  process.env.ADMIN_KEY_ENABLED = "true";
  try {
    const script = await call(accounts.getPendingAccounts, { headers: { "x-admin-key": key } });
    assert.equal(script.statusCode, 200);

    const fromBrowser = await call(accounts.getPendingAccounts, {
      headers: { "x-admin-key": key, ...FRONTEND },
    });
    assert.equal(fromBrowser.statusCode, 403);

    // Short keys are refused even when enabled.
    process.env.ADMIN_KEY = "short-key";
    const short = await call(accounts.getPendingAccounts, { headers: { "x-admin-key": "short-key" } });
    assert.equal(short.statusCode, 403);
  } finally {
    process.env.ADMIN_KEY = key;
    delete process.env.ADMIN_KEY_ENABLED;
  }
});

test("admin actions are audit-logged with who, what and from where", async () => {
  const admin = await createUser({ admin: true });
  const headers = { cookie: admin.cookie, ...FRONTEND };

  // Accepting an account request (also checks the boolean INSERT fix).
  const state = await db.prepare("SELECT id FROM states WHERE abbreviation = 'OH'").get();
  const email = `req-${RUN}@example.com`;
  const request = await db
    .prepare(
      `INSERT INTO account_creation_requests (full_name, email, county, state_id, status, created_at)
       VALUES ('Test Clerk', ?, ?, ?, 'pending', ?) RETURNING id`,
    )
    .get(email, COUNTY, state.id, Date.now());
  const accepted = await call(accounts.approveAccountRequest, {
    method: "PATCH",
    headers,
    body: { id: request.id },
  });
  assert.equal(accepted.statusCode, 200, JSON.stringify(accepted.body));
  const created = await db
    .prepare("SELECT approved, must_change_password FROM accounts WHERE username = ?")
    .get(email);
  assert.deepEqual(created, { approved: true, must_change_password: true });

  const origin = `https://${RUN}.example.gov`;
  const embed = await call(embedOrigins.createEmbedOrigin, {
    method: "POST",
    headers,
    body: { label: "Test", origin, state: "OH", county: "Franklin" },
  });
  assert.equal(embed.statusCode, 201, JSON.stringify(embed.body));

  const log = await call(accounts.getAdminAuditLog, {
    headers: { cookie: admin.cookie },
    url: "/admin/audit-log?limit=200",
  });
  assert.equal(log.statusCode, 200);
  const mine = log.body.entries.filter((entry) => entry.admin === admin.username);
  assert.deepEqual(mine.map((entry) => entry.action).sort(), ["account_request.approve", "embed_origin.create"]);
  const accept = mine.find((entry) => entry.action === "account_request.approve");
  assert.equal(accept.target, email);
  assert.equal(accept.via, "session");
  assert.equal(accept.ip, "203.0.113.7");
  assert.ok(!JSON.stringify(log.body).includes(accepted.body.account.temporaryPassword), "no secrets in the log");

  const anon = await call(accounts.getAdminAuditLog, {});
  assert.equal(anon.statusCode, 401);
});

test("signing out deletes the session", async () => {
  const user = await createUser({ admin: true });
  const res = await call(accounts.logout, { method: "POST", headers: { cookie: user.cookie } });
  assert.equal(res.statusCode, 200);
  assert.match(res.headers["set-cookie"], /session_token=;.*Max-Age=0/);
  const after = await call(accounts.getPendingAccounts, { headers: { cookie: user.cookie } });
  assert.equal(after.statusCode, 401);
});
