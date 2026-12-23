// Cloudflare Access in front of the admin API.
//
// When Access protects /admin/*, Cloudflare adds a signed JWT to every
// request it lets through, in the Cf-Access-Jwt-Assertion header. Checking
// that token here means the backend itself refuses admin requests that did
// not pass Access, e.g. ones sent straight to the Railway address.
//
// Turned on by setting both:
//   CF_ACCESS_TEAM_DOMAIN  e.g. countywyde.cloudflareaccess.com
//   CF_ACCESS_AUD          the Access application's "Application Audience
//                          (AUD) Tag"; several, comma-separated, are allowed
// Optional:
//   CF_ACCESS_REQUIRE_MATCHING_EMAIL=true
//                          the email Access signed in must be the same as the
//                          CountyWyde admin account's email.
//
// Setting only one of the two is treated as a misconfiguration and every
// admin request is refused, rather than silently running without Access.
const crypto = require("node:crypto");

const KEY_CACHE_MS = 60 * 60 * 1000;
const UNKNOWN_KID_REFETCH_MS = 60 * 1000;
const FETCH_TIMEOUT_MS = 5000;
const CLOCK_SKEW_SECONDS = 60;

let keyCache = { teamDomain: null, keys: new Map(), fetchedAt: 0 };
let fetchCerts = defaultFetchCerts;

function settings() {
  const teamDomain = String(process.env.CF_ACCESS_TEAM_DOMAIN || "")
    .trim()
    .replace(/^https?:\/\//i, "")
    .replace(/\/+$/, "")
    .toLowerCase();
  const audiences = String(process.env.CF_ACCESS_AUD || "")
    .split(",")
    .map((aud) => aud.trim())
    .filter(Boolean);
  return {
    teamDomain,
    audiences,
    enabled: Boolean(teamDomain || audiences.length),
    misconfigured: Boolean(teamDomain) !== audiences.length > 0,
    requireMatchingEmail:
      String(process.env.CF_ACCESS_REQUIRE_MATCHING_EMAIL || "").trim().toLowerCase() === "true",
  };
}

async function defaultFetchCerts(teamDomain) {
  const response = await fetch(`https://${teamDomain}/cdn-cgi/access/certs`, {
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    redirect: "error",
  });
  if (!response.ok) throw new Error(`Access certs request failed with ${response.status}`);
  return response.json();
}

async function loadKeys(teamDomain, { force = false } = {}) {
  const now = Date.now();
  const fresh =
    keyCache.teamDomain === teamDomain && now - keyCache.fetchedAt < KEY_CACHE_MS;
  if (fresh && !force) return keyCache.keys;
  if (force && keyCache.teamDomain === teamDomain && now - keyCache.fetchedAt < UNKNOWN_KID_REFETCH_MS) {
    return keyCache.keys;
  }

  const body = await fetchCerts(teamDomain);
  const keys = new Map();
  for (const jwk of Array.isArray(body?.keys) ? body.keys : []) {
    if (jwk?.kty !== "RSA" || !jwk.kid) continue;
    try {
      keys.set(jwk.kid, crypto.createPublicKey({ key: jwk, format: "jwk" }));
    } catch {
      // Skip keys Node can't import.
    }
  }
  keyCache = { teamDomain, keys, fetchedAt: now };
  return keys;
}

function decodePart(part) {
  return JSON.parse(Buffer.from(part, "base64url").toString("utf8"));
}

/**
 * Verify a Cloudflare Access JWT.
 * @returns {Promise<{ ok: true, email: string|null } | { ok: false, reason: string }>}
 */
async function verifyAccessToken(token, config = settings()) {
  const parts = String(token || "").split(".");
  if (parts.length !== 3 || parts.some((part) => !/^[A-Za-z0-9_-]+$/.test(part))) {
    return { ok: false, reason: "malformed" };
  }

  let header;
  let payload;
  try {
    header = decodePart(parts[0]);
    payload = decodePart(parts[1]);
  } catch {
    return { ok: false, reason: "malformed" };
  }

  // Only RS256: refuses "none", HS256-with-the-public-key and other
  // algorithm-confusion tricks.
  if (header?.alg !== "RS256" || typeof header.kid !== "string") {
    return { ok: false, reason: "bad_algorithm" };
  }

  let keys;
  try {
    keys = await loadKeys(config.teamDomain);
    if (!keys.has(header.kid)) keys = await loadKeys(config.teamDomain, { force: true });
  } catch (error) {
    console.error("[cfAccess] could not load Access signing keys:", error?.message);
    return { ok: false, reason: "keys_unavailable" };
  }
  const key = keys.get(header.kid);
  if (!key) return { ok: false, reason: "unknown_key" };

  const signed = Buffer.from(`${parts[0]}.${parts[1]}`);
  const signature = Buffer.from(parts[2], "base64url");
  if (!crypto.verify("RSA-SHA256", signed, key, signature)) {
    return { ok: false, reason: "bad_signature" };
  }

  const nowSeconds = Math.floor(Date.now() / 1000);
  if (payload.iss !== `https://${config.teamDomain}`) return { ok: false, reason: "bad_issuer" };
  const tokenAudiences = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
  if (!tokenAudiences.some((aud) => config.audiences.includes(aud))) {
    return { ok: false, reason: "bad_audience" };
  }
  if (typeof payload.exp !== "number" || payload.exp + CLOCK_SKEW_SECONDS < nowSeconds) {
    return { ok: false, reason: "expired" };
  }
  if (typeof payload.nbf === "number" && payload.nbf - CLOCK_SKEW_SECONDS > nowSeconds) {
    return { ok: false, reason: "not_yet_valid" };
  }

  const email = typeof payload.email === "string" ? payload.email.trim().toLowerCase() : null;
  return { ok: true, email };
}

/**
 * The Access check for one request. `enabled: false` means Access is not
 * configured and the caller should carry on as before.
 */
async function checkAccess(req) {
  const config = settings();
  if (!config.enabled) return { enabled: false, ok: true, email: null };
  if (config.misconfigured) {
    console.error(
      "[cfAccess] CF_ACCESS_TEAM_DOMAIN and CF_ACCESS_AUD must both be set; refusing admin requests",
    );
    return { enabled: true, ok: false, reason: "misconfigured" };
  }
  const token = req.headers["cf-access-jwt-assertion"];
  if (!token) return { enabled: true, ok: false, reason: "missing" };
  const result = await verifyAccessToken(token, config);
  return { enabled: true, requireMatchingEmail: config.requireMatchingEmail, ...result };
}

// Tests swap in a local key set instead of calling Cloudflare.
function _setCertsFetcherForTests(fetcher) {
  fetchCerts = fetcher || defaultFetchCerts;
  keyCache = { teamDomain: null, keys: new Map(), fetchedAt: 0 };
}

module.exports = { checkAccess, verifyAccessToken, _setCertsFetcherForTests };
