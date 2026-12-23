// Tests for admin sign-in hardening: authenticator apps (TOTP), Cloudflare
// Access token checks, client-IP resolution, admin alerts and the
// append-only audit log. Run against a disposable database, e.g.:
//   DATABASE_URL=postgres://.../countywyde_test node --test test/adminHardening.test.js
require("dotenv").config();
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const crypto = require("node:crypto");
const { EventEmitter } = require("node:events");

process.env.GEMINI_API_KEY = "test";
process.env.MILVUS_ADDRESS = "";
process.env.TOTP_ENCRYPTION_KEY = crypto.randomBytes(32).toString("hex");
delete process.env.ADMIN_SESSION_MAX_AGE_MINUTES;
delete process.env.ADMIN_KEY_ENABLED;
delete process.env.CF_ACCESS_TEAM_DOMAIN;
delete process.env.CF_ACCESS_AUD;
delete process.env.TRUST_PROXY;
delete process.env.CLOUDFLARE_PROXY;

const sentAlerts = [];
const sentCodes = [];
const emailPath = path.join(__dirname, "../src/lib/email.js");
require.cache[emailPath] = {
  id: emailPath,
  filename: emailPath,
  loaded: true,
  exports: {
    sendTwoFactorEmail: async ({ toEmail, code }) => sentCodes.push({ toEmail, code }),
    sendPasswordResetEmail: async () => {},
    sendAdminAlertEmail: async (alert) => sentAlerts.push(alert),
  },
};

const bcrypt = require("bcrypt");
const db = require("../src/lib/db");
const totp = require("../src/lib/totp");
const cfAccess = require("../src/lib/cfAccess");
const { getClientIp } = require("../src/lib/clientIp");
const { recordAdminSignIn } = require("../src/lib/adminAlerts");
const accounts = require("../src/controllers/accountControllers");
const adminTotp = require("../src/controllers/adminTotpControllers");

const RUN = crypto.randomBytes(4).toString("hex");
const COUNTY = `Hardentest${RUN.replace(/\d/g, "q")}`;
const FRONTEND = { origin: "http://localhost:3000" };
const PASSWORD = "correct horse battery staple";

let ipCounter = 10;
function freshIp() {
  ipCounter += 1;
  return `198.51.100.${ipCounter}`;
}

function makeReq({ headers = {}, body, url = "/", method = "GET", ip = "203.0.113.9" } = {}) {
  const req = new EventEmitter();
  req.headers = headers;
  req.url = url;
  req.method = method;
  req.socket = { remoteAddress: ip };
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

function cookieFrom(res, name) {
  const header = [].concat(res.headers["set-cookie"] || []);
  for (const cookie of header) {
    const match = new RegExp(`^${name}=([^;]*)`).exec(cookie);
    if (match && match[1]) return `${name}=${match[1]}`;
  }
  return null;
}

async function createAdmin({ withApp = false } = {}) {
  const state = await db.prepare("SELECT id FROM states WHERE abbreviation = 'OH'").get();
  const username = `hard-${RUN}-${crypto.randomBytes(3).toString("hex")}@example.com`;
  const account = await db
    .prepare(
      `INSERT INTO accounts (username, password_hash, county, state_id, approved, is_admin, must_change_password)
       VALUES (?, ?, ?, ?, TRUE, TRUE, FALSE) RETURNING id`,
    )
    .get(username, await bcrypt.hash(PASSWORD, 4), COUNTY, state.id);
  let secret = null;
  if (withApp) {
    secret = totp.generateSecret();
    await db
      .prepare("UPDATE accounts SET totp_secret_enc = ?, totp_enabled_at = ? WHERE id = ?")
      .run(totp.encryptSecret(secret, account.id), Date.now(), account.id);
  }
  return { id: account.id, username, secret };
}

// Sign in through the real endpoints; returns the session cookie.
async function signIn(user, { code, ip = freshIp() } = {}) {
  const login = await call(accounts.login, {
    method: "POST",
    body: { username: user.username, password: PASSWORD },
    ip,
  });
  assert.equal(login.statusCode, 200, JSON.stringify(login.body));
  const challenge = cookieFrom(login, "two_factor_token");
  const resolvedCode =
    code ?? (login.body.twoFactorMethod === "totp" ? null : sentCodes.at(-1).code);
  const verify = await call(accounts.verifyTwoFactor, {
    method: "POST",
    headers: { cookie: challenge },
    body: { code: resolvedCode },
    ip,
  });
  return { login, verify, challenge, cookie: cookieFrom(verify, "session_token") };
}

test.after(async () => {
  cfAccess._setCertsFetcherForTests(null);
  await db.ready;
  await db.prepare("DELETE FROM accounts WHERE username LIKE ?").run(`hard-${RUN}-%`);
  await db.pool.end();
});

// --- TOTP primitives -------------------------------------------------------

test("TOTP matches the RFC 6238 SHA-1 test vectors", () => {
  const secret = totp.base32Encode(Buffer.from("12345678901234567890"));
  // RFC 6238 appendix B, truncated to 6 digits.
  assert.equal(totp.codeForStep(secret, Math.floor(59 / 30)), "287082");
  assert.equal(totp.codeForStep(secret, Math.floor(1111111109 / 30)), "081804");
  assert.equal(totp.codeForStep(secret, Math.floor(1234567890 / 30)), "005924");
  assert.equal(totp.codeForStep(secret, Math.floor(2000000000 / 30)), "279037");
});

test("TOTP accepts one step of drift, refuses older steps and replays", () => {
  const secret = totp.generateSecret();
  const now = Date.now();
  const step = totp.currentStep(now);
  assert.equal(totp.verifyCode(secret, totp.codeForStep(secret, step), { nowMs: now }), step);
  assert.equal(totp.verifyCode(secret, totp.codeForStep(secret, step - 1), { nowMs: now }), step - 1);
  assert.equal(totp.verifyCode(secret, totp.codeForStep(secret, step - 3), { nowMs: now }), null);
  assert.equal(
    totp.verifyCode(secret, totp.codeForStep(secret, step), { nowMs: now, lastUsedStep: step }),
    null,
  );
  assert.equal(totp.verifyCode(secret, "12345", { nowMs: now }), null);
  assert.equal(totp.verifyCode(secret, "abcdef", { nowMs: now }), null);
});

test("TOTP secrets are encrypted and bound to their account", () => {
  const secret = totp.generateSecret();
  const stored = totp.encryptSecret(secret, 41);
  assert.ok(!stored.includes(secret));
  assert.equal(totp.decryptSecret(stored, 41), secret);
  assert.throws(() => totp.decryptSecret(stored, 42), "copied to another account");
  const tampered = `v1:${Buffer.from(Buffer.from(stored.slice(3), "base64").map((b, i) => (i === 40 ? b ^ 1 : b))).toString("base64")}`;
  assert.throws(() => totp.decryptSecret(tampered, 41), "tampered ciphertext");

  const saved = process.env.TOTP_ENCRYPTION_KEY;
  delete process.env.TOTP_ENCRYPTION_KEY;
  try {
    assert.throws(() => totp.encryptSecret(secret, 41), /TOTP_ENCRYPTION_KEY/);
  } finally {
    process.env.TOTP_ENCRYPTION_KEY = saved;
  }
});

// --- Client IP -------------------------------------------------------------

test("client IP: the frontend proxy's header counts only with the shared secret", () => {
  const req = (socket, headers = {}) => ({ socket: { remoteAddress: socket }, headers });
  const secret = "s".repeat(40);
  const proxied = (sentSecret, ip = "203.0.113.9") =>
    req("10.0.0.2", { "x-countywyde-client-ip": ip, "x-countywyde-proxy-secret": sentSecret });
  try {
    process.env.TRUST_PROXY = "none";

    // Not configured: the header is ignored, even with a matching value.
    delete process.env.PROXY_SHARED_SECRET;
    assert.equal(getClientIp(proxied(secret)), "10.0.0.2");

    process.env.PROXY_SHARED_SECRET = secret;
    assert.equal(getClientIp(proxied(secret)), "203.0.113.9");
    assert.equal(getClientIp(proxied("wrong")), "10.0.0.2", "wrong secret");
    assert.equal(getClientIp(proxied("")), "10.0.0.2", "missing secret");
    assert.equal(getClientIp(req("10.0.0.2", { "x-countywyde-client-ip": "203.0.113.9" })), "10.0.0.2");
    assert.equal(getClientIp(proxied(secret, "not-an-ip")), "10.0.0.2", "invalid address");
    assert.equal(getClientIp(proxied(secret, "::ffff:198.51.100.4")), "198.51.100.4");

    // A short secret is treated as not configured.
    process.env.PROXY_SHARED_SECRET = "short";
    assert.equal(getClientIp(proxied("short")), "10.0.0.2");
  } finally {
    delete process.env.TRUST_PROXY;
    delete process.env.PROXY_SHARED_SECRET;
  }
});

test("client IP: proxy headers are ignored unless a proxy is trusted", () => {
  const req = (socket, headers = {}) => ({ socket: { remoteAddress: socket }, headers });
  const spoof = { "x-forwarded-for": "1.1.1.1", "cf-connecting-ip": "2.2.2.2" };
  try {
    process.env.TRUST_PROXY = "none";
    assert.equal(getClientIp(req("::ffff:203.0.113.5", spoof)), "203.0.113.5");

    process.env.TRUST_PROXY = "1";
    assert.equal(
      getClientIp(req("10.0.0.2", { "x-forwarded-for": "6.6.6.6, 203.0.113.5" })),
      "203.0.113.5",
      "last hop, not the client-supplied first one",
    );
    assert.equal(getClientIp(req("10.0.0.2", { "x-forwarded-for": "garbage" })), "10.0.0.2");

    // Cloudflare: CF-Connecting-IP only counts when the hop is Cloudflare's.
    process.env.CLOUDFLARE_PROXY = "true";
    assert.equal(
      getClientIp(req("10.0.0.2", { "x-forwarded-for": "203.0.113.5, 104.16.0.1", "cf-connecting-ip": "198.51.100.7" })),
      "198.51.100.7",
    );
    assert.equal(
      getClientIp(req("10.0.0.2", { "x-forwarded-for": "203.0.113.5", "cf-connecting-ip": "198.51.100.7" })),
      "203.0.113.5",
      "forged CF-Connecting-IP from a non-Cloudflare address is ignored",
    );
    assert.equal(
      getClientIp(req("10.0.0.2", { "x-forwarded-for": "2606:4700::1", "cf-connecting-ip": "not-an-ip" })),
      "2606:4700::1",
    );

    // A tunnel's private address can be trusted explicitly.
    process.env.TRUST_PROXY = "none";
    process.env.CLOUDFLARE_TRUSTED_PROXIES = "fd12::/16";
    assert.equal(getClientIp(req("fd12::abcd", { "cf-connecting-ip": "198.51.100.8" })), "198.51.100.8");
  } finally {
    delete process.env.TRUST_PROXY;
    delete process.env.CLOUDFLARE_PROXY;
    delete process.env.CLOUDFLARE_TRUSTED_PROXIES;
  }
});

// --- Cloudflare Access -----------------------------------------------------

const TEAM = "countywyde-test.cloudflareaccess.com";
const AUD = "aud-tag-0123456789";
const { privateKey, publicKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
const other = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });

function signJwt(payload, { key = privateKey, kid = "k1", alg = "RS256" } = {}) {
  const enc = (obj) => Buffer.from(JSON.stringify(obj)).toString("base64url");
  const head = enc({ alg, kid, typ: "JWT" });
  const body = enc(payload);
  const sig = crypto.sign("RSA-SHA256", Buffer.from(`${head}.${body}`), key).toString("base64url");
  return `${head}.${body}.${sig}`;
}

function accessClaims(overrides = {}) {
  const now = Math.floor(Date.now() / 1000);
  return { iss: `https://${TEAM}`, aud: [AUD], exp: now + 300, iat: now, nbf: now, email: "x@example.com", ...overrides };
}

function withAccess(fn) {
  return async () => {
    process.env.CF_ACCESS_TEAM_DOMAIN = TEAM;
    process.env.CF_ACCESS_AUD = AUD;
    cfAccess._setCertsFetcherForTests(async (team) => {
      assert.equal(team, TEAM);
      return { keys: [{ ...publicKey.export({ format: "jwk" }), kid: "k1", alg: "RS256" }] };
    });
    try {
      await fn();
    } finally {
      delete process.env.CF_ACCESS_TEAM_DOMAIN;
      delete process.env.CF_ACCESS_AUD;
      delete process.env.CF_ACCESS_REQUIRE_MATCHING_EMAIL;
      cfAccess._setCertsFetcherForTests(null);
    }
  };
}

test(
  "Cloudflare Access: valid tokens pass, forged or wrong ones don't",
  withAccess(async () => {
    const good = await cfAccess.verifyAccessToken(signJwt(accessClaims()), {
      teamDomain: TEAM,
      audiences: [AUD],
    });
    assert.deepEqual(good, { ok: true, email: "x@example.com" });

    const enc = (obj) => Buffer.from(JSON.stringify(obj)).toString("base64url");
    const cases = {
      malformed: "not-a-jwt",
      bad_algorithm: `${enc({ alg: "none", kid: "k1" })}.${enc(accessClaims())}.x`,
      bad_signature: signJwt(accessClaims(), { key: other.privateKey }),
      unknown_key: signJwt(accessClaims(), { kid: "nope" }),
      bad_issuer: signJwt(accessClaims({ iss: "https://evil.cloudflareaccess.com" })),
      bad_audience: signJwt(accessClaims({ aud: ["someone-elses-app"] })),
      expired: signJwt(accessClaims({ exp: Math.floor(Date.now() / 1000) - 3600 })),
      not_yet_valid: signJwt(accessClaims({ nbf: Math.floor(Date.now() / 1000) + 3600 })),
    };
    // HS256 signed with the public key (algorithm confusion).
    const hsHead = enc({ alg: "HS256", kid: "k1" });
    const hsBody = enc(accessClaims());
    cases.bad_algorithm_hs256 = `${hsHead}.${hsBody}.${crypto
      .createHmac("sha256", publicKey.export({ type: "spki", format: "pem" }))
      .update(`${hsHead}.${hsBody}`)
      .digest("base64url")}`;

    for (const [expected, token] of Object.entries(cases)) {
      const result = await cfAccess.verifyAccessToken(token, { teamDomain: TEAM, audiences: [AUD] });
      assert.equal(result.ok, false, expected);
      assert.equal(result.reason, expected.replace("_hs256", ""), expected);
    }
  }),
);

test(
  "Cloudflare Access: admin endpoints require the token when configured",
  withAccess(async () => {
    const admin = await createAdmin({ withApp: true });
    const { cookie } = await signIn(admin, { code: totp.codeForStep(admin.secret, totp.currentStep()) });
    assert.ok(cookie);

    const without = await call(accounts.getPendingAccounts, { headers: { cookie } });
    assert.equal(without.statusCode, 403);
    assert.equal(without.body.code, "admin_access_required");

    const forged = await call(accounts.getPendingAccounts, {
      headers: { cookie, "cf-access-jwt-assertion": signJwt(accessClaims(), { key: other.privateKey }) },
    });
    assert.equal(forged.body.code, "admin_access_required");

    const ok = await call(accounts.getPendingAccounts, {
      headers: { cookie, "cf-access-jwt-assertion": signJwt(accessClaims()) },
    });
    assert.equal(ok.statusCode, 200, JSON.stringify(ok.body));

    // The admin key doesn't skip Access either.
    process.env.ADMIN_KEY_ENABLED = "true";
    process.env.ADMIN_KEY = "k".repeat(40);
    try {
      const key = await call(accounts.getPendingAccounts, { headers: { "x-admin-key": "k".repeat(40) } });
      assert.equal(key.body.code, "admin_access_required");
    } finally {
      delete process.env.ADMIN_KEY_ENABLED;
      delete process.env.ADMIN_KEY;
    }

    process.env.CF_ACCESS_REQUIRE_MATCHING_EMAIL = "true";
    const mismatch = await call(accounts.getPendingAccounts, {
      headers: { cookie, "cf-access-jwt-assertion": signJwt(accessClaims({ email: "someone@else.com" })) },
    });
    assert.equal(mismatch.body.code, "admin_access_mismatch");
    const match = await call(accounts.getPendingAccounts, {
      headers: { cookie, "cf-access-jwt-assertion": signJwt(accessClaims({ email: admin.username.toUpperCase() })) },
    });
    assert.equal(match.statusCode, 200);

    // Half-configured Access fails closed.
    delete process.env.CF_ACCESS_AUD;
    const half = await call(accounts.getPendingAccounts, {
      headers: { cookie, "cf-access-jwt-assertion": signJwt(accessClaims()) },
    });
    assert.equal(half.body.code, "admin_access_required");
  }),
);

// --- Authenticator app: setup and sign-in ----------------------------------

test("an admin without an authenticator app can only reach setup", async () => {
  const admin = await createAdmin();
  const { login, cookie } = await signIn(admin);
  assert.equal(login.body.twoFactorMethod, "email");
  assert.ok(cookie);

  const blocked = await call(accounts.getPendingAccounts, { headers: { cookie } });
  assert.equal(blocked.statusCode, 403);
  assert.equal(blocked.body.code, "admin_totp_setup_required");

  // Setup needs the password, the frontend Origin and a fresh session.
  const noOrigin = await call(adminTotp.setupTotp, {
    method: "POST",
    headers: { cookie },
    body: { password: PASSWORD },
  });
  assert.equal(noOrigin.body.code, "bad_origin");
  const wrongPassword = await call(adminTotp.setupTotp, {
    method: "POST",
    headers: { cookie, ...FRONTEND },
    body: { password: "nope" },
  });
  assert.equal(wrongPassword.statusCode, 401);
});

test("setting up the app, then signing in with it (codes can't be replayed)", async () => {
  sentAlerts.length = 0;
  const admin = await createAdmin();
  const first = await signIn(admin);
  const second = await signIn(admin); // another browser, emailed code
  const headers = { cookie: first.cookie, ...FRONTEND };

  const setup = await call(adminTotp.setupTotp, {
    method: "POST",
    headers,
    body: { password: PASSWORD },
  });
  assert.equal(setup.statusCode, 200, JSON.stringify(setup.body));
  assert.match(setup.body.otpauthUrl, /^otpauth:\/\/totp\/CountyWyde:/);
  const stored = await db
    .prepare("SELECT totp_pending_secret_enc, totp_enabled_at FROM accounts WHERE id = ?")
    .get(admin.id);
  assert.ok(!stored.totp_pending_secret_enc.includes(setup.body.secret), "secret stored encrypted");
  assert.equal(stored.totp_enabled_at, null, "not active until confirmed");

  const wrong = await call(adminTotp.confirmTotp, { method: "POST", headers, body: { code: "000000" } });
  assert.equal(wrong.statusCode, 400);

  const step = totp.currentStep();
  const confirm = await call(adminTotp.confirmTotp, {
    method: "POST",
    headers,
    body: { code: totp.codeForStep(setup.body.secret, step) },
  });
  assert.equal(confirm.statusCode, 200, JSON.stringify(confirm.body));

  // This browser is now app-verified; the other emailed-code session is gone.
  const allowed = await call(accounts.getPendingAccounts, { headers: { cookie: first.cookie } });
  assert.equal(allowed.statusCode, 200, JSON.stringify(allowed.body));
  const gone = await call(accounts.getPendingAccounts, { headers: { cookie: second.cookie } });
  assert.equal(gone.body.code, "admin_login_required");

  // It can't be replaced from the web.
  const again = await call(adminTotp.setupTotp, {
    method: "POST",
    headers,
    body: { password: PASSWORD },
  });
  assert.equal(again.statusCode, 409);

  // Logged and alerted.
  const logged = await db
    .prepare("SELECT action FROM admin_audit_log WHERE target = ? ORDER BY id DESC LIMIT 1")
    .get(admin.username);
  assert.equal(logged.action, "admin.totp_enroll");
  assert.ok(sentAlerts.some((a) => a.subject.includes("Authenticator app set up")));

  // Sign-in now asks for the app, sends no email, and the code used to
  // confirm setup can't be reused.
  const emailsBefore = sentCodes.length;
  const reuse = await signIn(admin, { code: totp.codeForStep(setup.body.secret, step) });
  assert.equal(reuse.login.body.twoFactorMethod, "totp");
  assert.equal(sentCodes.length, emailsBefore, "no emailed code for app sign-ins");
  assert.equal(reuse.verify.statusCode, 401, "replayed code refused");

  // A lost phone can't be worked around by asking for an email code.
  const resend = await call(accounts.resendTwoFactor, { method: "POST", headers: { cookie: reuse.challenge } });
  assert.equal(resend.statusCode, 400);

  // The next code works once, then is refused.
  const nextCode = totp.codeForStep(setup.body.secret, step + 1);
  const ok = await signIn(admin, { code: nextCode });
  assert.equal(ok.verify.statusCode, 200, JSON.stringify(ok.verify.body));
  const admitted = await call(accounts.getPendingAccounts, { headers: { cookie: ok.cookie } });
  assert.equal(admitted.statusCode, 200);
  const replay = await signIn(admin, { code: nextCode });
  assert.equal(replay.verify.statusCode, 401);
});

test("confirming setup allows 5 wrong codes per attempt, from any IPs", async () => {
  const admin = await createAdmin();
  const { cookie } = await signIn(admin);
  const headers = { cookie, ...FRONTEND };
  const setup = await call(adminTotp.setupTotp, { method: "POST", headers, body: { password: PASSWORD } });
  assert.equal(setup.statusCode, 200);

  const errors = [];
  for (let i = 0; i < 5; i += 1) {
    const res = await call(adminTotp.confirmTotp, {
      method: "POST",
      headers,
      body: { code: String(300000 + i) },
      ip: freshIp(),
    });
    errors.push(res.body.code || "mismatch");
  }
  assert.deepEqual(errors, ["mismatch", "mismatch", "mismatch", "mismatch", "totp_setup_restart"]);

  // The secret is gone: even the right code now needs a fresh setup.
  const late = await call(adminTotp.confirmTotp, {
    method: "POST",
    headers,
    body: { code: totp.codeForStep(setup.body.secret, totp.currentStep()) },
  });
  assert.equal(late.statusCode, 400);
  const row = await db.prepare("SELECT totp_enabled_at, totp_pending_secret_enc FROM accounts WHERE id = ?").get(admin.id);
  assert.deepEqual(row, { totp_enabled_at: null, totp_pending_secret_enc: null });
});

test("TOTP sign-in locks after 5 wrong codes", async () => {
  const admin = await createAdmin({ withApp: true });
  const ip = freshIp();
  const login = await call(accounts.login, {
    method: "POST",
    body: { username: admin.username, password: PASSWORD },
    ip,
  });
  const challenge = cookieFrom(login, "two_factor_token");
  const statuses = [];
  for (let i = 0; i < 6; i += 1) {
    const res = await call(accounts.verifyTwoFactor, {
      method: "POST",
      headers: { cookie: challenge },
      body: { code: String(100000 + i) },
      ip,
    });
    statuses.push(res.statusCode);
  }
  assert.deepEqual(statuses, [401, 401, 401, 401, 429, 401]);
  // Even the right code is refused on a locked challenge.
  const right = await call(accounts.verifyTwoFactor, {
    method: "POST",
    headers: { cookie: challenge },
    body: { code: totp.codeForStep(admin.secret, totp.currentStep()) },
    ip,
  });
  assert.equal(right.statusCode, 401);
});

test("an app-enabled admin's emailed-code session is refused", async () => {
  const admin = await createAdmin({ withApp: true });
  const token = crypto.randomBytes(16).toString("hex");
  await db
    .prepare("INSERT INTO sessions (user_id, token, expires_at, created_at, mfa_method) VALUES (?, ?, ?, ?, 'email')")
    .run(admin.id, crypto.createHash("sha256").update(token).digest("hex"), Date.now() + 3600000, Date.now());
  const res = await call(accounts.getPendingAccounts, { headers: { cookie: `session_token=${token}` } });
  assert.equal(res.statusCode, 401);
  assert.equal(res.body.code, "admin_reauth_required");
});

test("admin sign-ins expire after 60 minutes by default", async () => {
  const admin = await createAdmin({ withApp: true });
  const token = crypto.randomBytes(16).toString("hex");
  await db
    .prepare("INSERT INTO sessions (user_id, token, expires_at, created_at, mfa_method) VALUES (?, ?, ?, ?, 'totp')")
    .run(admin.id, crypto.createHash("sha256").update(token).digest("hex"), Date.now() + 3600000, Date.now() - 61 * 60 * 1000);
  const res = await call(accounts.getPendingAccounts, { headers: { cookie: `session_token=${token}` } });
  assert.equal(res.body.code, "admin_reauth_required");
});

// --- Alerts ----------------------------------------------------------------

test("admins are alerted the first time an admin signs in from a new IP", async () => {
  const admin = await createAdmin({ withApp: true });
  sentAlerts.length = 0;
  const ip = freshIp();
  await recordAdminSignIn({ accountId: admin.id, username: admin.username, ip, userAgent: "test" });
  await recordAdminSignIn({ accountId: admin.id, username: admin.username, ip, userAgent: "test" });
  const mine = sentAlerts.filter((a) => a.subject.includes(admin.username));
  assert.equal(mine.length, 1);
  assert.ok(mine[0].toEmails.includes(admin.username));
  assert.ok(mine[0].lines.some((line) => line.includes(ip)));

  await recordAdminSignIn({ accountId: admin.id, username: admin.username, ip: freshIp(), userAgent: "test" });
  assert.equal(sentAlerts.filter((a) => a.subject.includes(admin.username)).length, 2);
});

// --- Append-only audit log -------------------------------------------------

test("the audit log can't be edited, deleted or truncated", async () => {
  const admin = await createAdmin({ withApp: true });
  const row = await db
    .prepare(
      `INSERT INTO admin_audit_log (admin_account_id, admin_username, via, action, target, created_at)
       VALUES (?, ?, 'session', 'test.event', ?, ?) RETURNING id`,
    )
    .get(admin.id, admin.username, `audit-${RUN}`, Date.now());

  await assert.rejects(
    db.prepare("UPDATE admin_audit_log SET action = 'covered.up' WHERE id = ?").run(row.id),
    /append-only/,
  );
  await assert.rejects(db.prepare("DELETE FROM admin_audit_log WHERE id = ?").run(row.id), /append-only/);
  await assert.rejects(db.prepare("TRUNCATE admin_audit_log").run(), /append-only/);
  // The NULL-out-only trick is refused when anything else changes too.
  await assert.rejects(
    db
      .prepare("UPDATE admin_audit_log SET admin_account_id = NULL, target = 'x' WHERE id = ?")
      .run(row.id),
    /append-only/,
  );

  // Deleting the admin's account still works; the entry keeps their name.
  await db.prepare("DELETE FROM accounts WHERE id = ?").run(admin.id);
  const after = await db
    .prepare("SELECT admin_account_id, admin_username, action FROM admin_audit_log WHERE id = ?")
    .get(row.id);
  assert.deepEqual(after, { admin_account_id: null, admin_username: admin.username, action: "test.event" });
});

// --- Security bookkeeping (regression) --------------------------------------

test("repeated suspicious requests from one IP add up instead of crashing", async () => {
  const security = require("../src/lib/security");
  const ip = `192.0.2.${Math.floor(Math.random() * 200) + 20}`;
  await security.clearSecurityForIp(ip);
  const fake404 = () =>
    security.completeRequest(
      { method: "GET", url: "/nope", headers: {}, socket: { remoteAddress: ip } },
      { statusCode: 404 },
      { startedAt: Date.now(), requestId: "t", ip, path: "/nope" },
    );
  // Before the fix, the second one threw (NULL reset_at) as an unhandled rejection.
  await fake404();
  await fake404();
  await fake404();
  const snapshot = await security.getSecuritySnapshot(500);
  const mine = snapshot.suspicious.find((row) => row.ip === ip);
  assert.equal(mine.score, 3);
  assert.equal(typeof mine.resetAt, "number");
  assert.ok(mine.resetAt > Date.now());
  await security.clearSecurityForIp(ip);
});

test("changing and resetting a password work and clear the temporary-password flag", async () => {
  const admin = await createAdmin();
  await db.prepare("UPDATE accounts SET must_change_password = TRUE WHERE id = ?").run(admin.id);
  const { cookie } = await signIn(admin);

  const changed = await call(accounts.changePassword, {
    method: "PATCH",
    headers: { cookie },
    body: { currentPassword: PASSWORD, newPassword: "A-brand-new-passw0rd" },
  });
  assert.equal(changed.statusCode, 200, JSON.stringify(changed.body));
  let row = await db.prepare("SELECT must_change_password FROM accounts WHERE id = ?").get(admin.id);
  assert.equal(row.must_change_password, false);

  await db.prepare("UPDATE accounts SET must_change_password = TRUE WHERE id = ?").run(admin.id);
  const forgot = await call(accounts.requestPasswordReset, {
    method: "POST",
    body: { email: admin.username },
    ip: freshIp(),
  });
  const token = new URL(forgot.body.resetUrl).searchParams.get("token");
  const reset = await call(accounts.resetPasswordWithToken, {
    method: "POST",
    body: { token, newPassword: "Yet-another-passw0rd" },
    ip: freshIp(),
  });
  assert.equal(reset.statusCode, 200, JSON.stringify(reset.body));
  row = await db.prepare("SELECT must_change_password FROM accounts WHERE id = ?").get(admin.id);
  assert.equal(row.must_change_password, false);
});

test("unexpected errors don't reach the client", async () => {
  const helper = require("../src/controllers/helperController");
  const res = { headers: {}, setHeader(k, v) { this.headers[k] = v; }, end(b) { this.body = JSON.parse(b); } };
  const original = console.error;
  console.error = () => {};
  try {
    helper.sendRequestError(res, new Error('column "must_change_password" is of type boolean'));
  } finally {
    console.error = original;
  }
  assert.equal(res.statusCode, 500);
  assert.ok(!JSON.stringify(res.body).includes("column"));
  helper.sendRequestError(res, new Error("Payload too large"));
  assert.deepEqual([res.statusCode, res.body.error], [413, "Payload too large"]);
});

// --- Managing admins from the admin page -------------------------------------

const adminManagement = require("../src/controllers/adminManagementControllers");

// A fresh authenticator-app session for an admin (what the admin page has).
async function appSession(admin) {
  const token = crypto.randomBytes(16).toString("hex");
  await db
    .prepare("INSERT INTO sessions (user_id, token, expires_at, created_at, mfa_method) VALUES (?, ?, ?, ?, 'totp')")
    .run(admin.id, crypto.createHash("sha256").update(token).digest("hex"), Date.now() + 3600000, Date.now());
  return { cookie: `session_token=${token}`, ...FRONTEND };
}

async function createCountyUser() {
  const state = await db.prepare("SELECT id FROM states WHERE abbreviation = 'OH'").get();
  const username = `hard-${RUN}-user-${crypto.randomBytes(3).toString("hex")}@example.com`;
  return db
    .prepare(
      `INSERT INTO accounts (username, password_hash, county, state_id, approved, is_admin, must_change_password)
       VALUES (?, ?, ?, ?, TRUE, FALSE, FALSE) RETURNING id, username`,
    )
    .get(username, await bcrypt.hash(PASSWORD, 4), COUNTY, state.id);
}

test("admins can grant, create and remove admins from the admin page", async () => {
  const admin = await createAdmin({ withApp: true });
  const headers = await appSession(admin);
  const user = await createCountyUser();

  // The password is checked again, and the request must come from the site.
  let res = await call(adminManagement.grantAdmin, {
    method: "POST", headers, body: { username: user.username, password: "wrong" },
  });
  assert.equal(res.statusCode, 403);
  assert.equal(res.body.code, "bad_password");
  res = await call(adminManagement.grantAdmin, {
    method: "POST", headers: { cookie: headers.cookie }, body: { username: user.username, password: PASSWORD },
  });
  assert.equal(res.body.code, "bad_origin");

  // Existing account: becomes an admin, keeps its county.
  sentAlerts.length = 0;
  res = await call(adminManagement.grantAdmin, {
    method: "POST", headers, body: { username: user.username.toUpperCase(), password: PASSWORD },
  });
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  assert.equal(res.body.temporaryPassword, undefined);
  let row = await db.prepare("SELECT is_admin, county FROM accounts WHERE id = ?").get(user.id);
  assert.deepEqual([row.is_admin, row.county], [true, COUNTY]);
  assert.match(sentAlerts.at(-1).subject, /New admin/);
  res = await call(adminManagement.grantAdmin, {
    method: "POST", headers, body: { username: user.username, password: PASSWORD },
  });
  assert.equal(res.statusCode, 409, "already an admin");

  // No account: asks first, then creates an admin-only one.
  const newEmail = `hard-${RUN}-new@example.com`;
  res = await call(adminManagement.grantAdmin, {
    method: "POST", headers, body: { username: newEmail, password: PASSWORD },
  });
  assert.equal(res.statusCode, 404);
  assert.equal(res.body.code, "account_not_found");
  assert.equal(await db.prepare("SELECT id FROM accounts WHERE username = ?").get(newEmail), null);
  res = await call(adminManagement.grantAdmin, {
    method: "POST", headers, body: { username: newEmail, password: PASSWORD, create: true },
  });
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  assert.equal(res.body.temporaryPassword.length, 20);
  row = await db
    .prepare("SELECT id, is_admin, approved, must_change_password, county, state_id, password_hash FROM accounts WHERE username = ?")
    .get(newEmail);
  assert.deepEqual(
    [row.is_admin, row.approved, row.must_change_password, row.county, row.state_id],
    [true, true, true, "", null],
  );
  assert.ok(await bcrypt.compare(res.body.temporaryPassword, row.password_hash));
  assert.ok(!JSON.stringify(sentAlerts).includes(res.body.temporaryPassword), "password never emailed");

  // The list shows them, marks who's still on a one-time password, and you.
  res = await call(adminManagement.listAdmins, { headers });
  const listed = Object.fromEntries(res.body.admins.map((a) => [a.username, a]));
  assert.equal(listed[admin.username].isYou, true);
  assert.equal(listed[admin.username].authenticatorSetUp, true);
  assert.equal(listed[newEmail].pendingFirstSignIn, true);
  assert.equal(listed[user.username].county, COUNTY);

  // Removal: not yourself; signs the removed admin out and tells them.
  res = await call(adminManagement.revokeAdmin, {
    method: "DELETE", headers, body: { id: admin.id, password: PASSWORD },
  });
  assert.equal(res.statusCode, 400);
  const userSession = await appSession(user);
  sentAlerts.length = 0;
  res = await call(adminManagement.revokeAdmin, {
    method: "DELETE", headers, body: { id: user.id, password: PASSWORD },
  });
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  row = await db.prepare("SELECT is_admin FROM accounts WHERE id = ?").get(user.id);
  assert.equal(row.is_admin, false);
  res = await call(adminManagement.listAdmins, { headers: userSession });
  assert.equal(res.statusCode, 401, "their session was ended");
  assert.ok(sentAlerts.at(-1).toEmails.includes(user.username));
  res = await call(adminManagement.revokeAdmin, {
    method: "DELETE", headers, body: { id: user.id, password: PASSWORD },
  });
  assert.equal(res.statusCode, 404, "no longer an admin");

  // Non-admins can't use any of it.
  res = await call(adminManagement.listAdmins, { headers: await appSession(user) });
  assert.equal(res.body.code, "not_admin");
});

test("wrong passwords for admin changes are limited", async () => {
  const admin = await createAdmin({ withApp: true });
  const headers = await appSession(admin);
  const body = { username: `hard-${RUN}-x@example.com`, password: "nope" };
  for (let i = 0; i < 5; i += 1) {
    const res = await call(adminManagement.grantAdmin, { method: "POST", headers, body });
    assert.equal(res.statusCode, 403);
  }
  const res = await call(adminManagement.grantAdmin, {
    method: "POST", headers, body: { ...body, password: PASSWORD },
  });
  assert.equal(res.statusCode, 429, "even the right password waits");
});
