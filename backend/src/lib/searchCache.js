// Redis cache for popular search queries, kept separately per county.
//
// - Each county (county + state, since county names repeat across states) has
//   its own popularity counter. A query is only cached once it has been asked
//   SEARCH_CACHE_MIN_HITS times in that county within the last 1-2 weeks, so
//   one-off questions never take up cache space.
// - Cached answers are keyed by a per-county "version" number. Any write to
//   the county's documents (upload, delete, push API, website monitor) bumps
//   the version, so the next search computes a fresh answer from the newest
//   documents instead of serving a stale one. Old entries expire by TTL.
// - Queries are stored only as SHA-256 hashes, never as plain text.
// - Redis is strictly optional. With REDIS_URL unset, or Redis down or slow,
//   every call here resolves quickly to "no cache" and search works as before.
const crypto = require("node:crypto");
const { createClient } = require("redis");

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
const OP_TIMEOUT_MS = 250;

let client = null;
let lastErrorLogAt = 0;

function settings() {
  const num = (value, fallback) => {
    const parsed = Number(value);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
  };
  return {
    url: process.env.REDIS_URL || "",
    enabled: process.env.SEARCH_CACHE_ENABLED !== "false",
    ttlSeconds: Math.floor(num(process.env.SEARCH_CACHE_TTL_SECONDS, 6 * 60 * 60)),
    minHits: Math.floor(num(process.env.SEARCH_CACHE_MIN_HITS, 3)),
    prefix: process.env.SEARCH_CACHE_PREFIX || "cw:search",
  };
}

function logError(error) {
  // Redis errors repeat on every reconnect attempt; don't flood the log.
  const now = Date.now();
  if (now - lastErrorLogAt < 60_000) return;
  lastErrorLogAt = now;
  console.error("[searchCache] Redis unavailable, searching without cache:", error?.message || error);
}

// Connects in the background on first use. Never waits for the connection:
// until Redis is ready, callers just get cache misses.
function getClient() {
  const config = settings();
  if (!config.enabled || !config.url) return null;
  if (!client) {
    client = createClient({
      url: config.url,
      // Fail commands immediately while disconnected instead of queueing them.
      disableOfflineQueue: true,
      socket: {
        connectTimeout: 2000,
        reconnectStrategy: (retries) => Math.min(500 * 2 ** retries, 30_000),
      },
    });
    client.on("error", logError);
    // The cache alone must never keep the process alive (scripts, tests);
    // the HTTP server does that in production.
    client.unref();
    client.connect().catch(logError);
  }
  return client.isReady ? client : null;
}

function withTimeout(promise) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error("Redis timed out")), OP_TIMEOUT_MS);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/** Lowercase, Unicode-normalize, drop punctuation, collapse whitespace. */
function normalizeQuery(prompt) {
  return String(prompt || "")
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 2000);
}

function countyKey(county, state) {
  const part = (value) => encodeURIComponent(String(value || "").trim().toLowerCase());
  return `${part(state)}:${part(county)}`;
}

function keys(county, state, queryHash, now = Date.now()) {
  const { prefix } = settings();
  const scope = countyKey(county, state);
  const week = Math.floor(now / WEEK_MS);
  return {
    version: `${prefix}:ver:${scope}`,
    popularThisWeek: `${prefix}:pop:${scope}:${week}`,
    popularLastWeek: `${prefix}:pop:${scope}:${week - 1}`,
    result: (version) => `${prefix}:res:${scope}:v${version}:${queryHash}`,
  };
}

/**
 * Count this query towards the county's popular queries and look up a cached
 * answer. Returns { hit, store }: hit is the cached response body (or null),
 * and store(body) caches a freshly computed answer if the query is popular.
 */
async function lookup({ county, state, prompt }) {
  const miss = { hit: null, popularity: 0, store: async () => false };
  const redis = getClient();
  const normalized = normalizeQuery(prompt);
  if (!redis || !normalized) return miss;

  const queryHash = crypto.createHash("sha256").update(normalized).digest("hex");
  const k = keys(county, state, queryHash);
  const config = settings();

  try {
    const [version, hitsThisWeek, hitsLastWeek] = await withTimeout(
      redis
        .multi()
        .get(k.version)
        .zIncrBy(k.popularThisWeek, 1, queryHash)
        .zScore(k.popularLastWeek, queryHash)
        .expire(k.popularThisWeek, Math.ceil((2 * WEEK_MS) / 1000))
        .exec(),
    );
    const popularity = Number(hitsThisWeek || 0) + Number(hitsLastWeek || 0);
    // Read the version once and reuse it for the store: if the county's
    // documents change while this search runs, the answer lands under the old
    // version and is never served.
    const resultKey = k.result(Number(version || 0));
    const cached = await withTimeout(redis.get(resultKey));

    let hit = null;
    if (cached) {
      try {
        hit = JSON.parse(cached);
      } catch {
        hit = null;
      }
    }

    return {
      hit,
      popularity,
      store: async (body) => {
        if (popularity < config.minHits) return false;
        try {
          await withTimeout(redis.set(resultKey, JSON.stringify(body), { EX: config.ttlSeconds }));
          return true;
        } catch (error) {
          logError(error);
          return false;
        }
      },
    };
  } catch (error) {
    logError(error);
    return miss;
  }
}

/**
 * Mark a county's documents as changed so cached answers stop being served.
 * Safe to call with Redis down (entries then age out via TTL).
 */
async function invalidateCounty(county, state) {
  const redis = getClient();
  if (!redis || !county || !state) return false;
  try {
    await withTimeout(redis.incr(keys(county, state, "").version));
    return true;
  } catch (error) {
    logError(error);
    return false;
  }
}

/** Resolves once connected (or after timeoutMs). For startup logging and tests. */
async function ready(timeoutMs = 2000) {
  getClient();
  const deadline = Date.now() + timeoutMs;
  while (client && !client.isReady && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return Boolean(client?.isReady);
}

async function close() {
  const current = client;
  client = null;
  if (current) {
    try {
      await current.close();
    } catch {
      current.destroy?.();
    }
  }
}

module.exports = {
  lookup,
  invalidateCounty,
  normalizeQuery,
  ready,
  close,
};
