// Tests for the per-county Redis cache of popular search queries, end to end
// through POST /search with Gemini stubbed out. Needs Postgres and Redis:
//   REDIS_URL=redis://127.0.0.1:6379 DATABASE_URL=postgres://.../countywyde_test \
//     node --test test/searchCache.test.js
// Skipped when REDIS_URL is not set.
require("dotenv").config();
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const crypto = require("node:crypto");
const { EventEmitter } = require("node:events");

const REDIS_URL = process.env.REDIS_URL;
const RUN = crypto.randomBytes(4).toString("hex");
process.env.GEMINI_API_KEY = "test";
process.env.MILVUS_ADDRESS = "";
process.env.SEARCH_CACHE_MIN_HITS = "2";
process.env.SEARCH_CACHE_PREFIX = `cwtest:${RUN}`;

// Every chunk and query embeds to the same vector, so ranking is decided by
// keywords and recency, and no test ever calls Gemini.
const embeddingsPath = path.join(__dirname, "../src/lib/embeddings.js");
require.cache[embeddingsPath] = {
  id: embeddingsPath,
  filename: embeddingsPath,
  loaded: true,
  exports: {
    embedText: async () => [1, 0, 0],
    cosineSimilarity: () => 0.9,
    attachEmbeddings: async (records) => records,
  },
};

const generated = [];
const geminiPath = require.resolve("@google/generative-ai");
require.cache[geminiPath] = {
  id: geminiPath,
  filename: geminiPath,
  loaded: true,
  exports: {
    GoogleGenerativeAI: class {
      getGenerativeModel() {
        return {
          generateContent: async (prompt) => {
            generated.push(prompt);
            return { response: { text: () => `answer #${generated.length}` } };
          },
        };
      }
    },
  },
};

const db = require("../src/lib/db");
const { insertChunks, deleteChunksBySource } = require("../src/lib/uploadStore");
const searchCache = require("../src/lib/searchCache");
const { postSearch } = require("../src/controllers/searchControllers");

const COUNTY = `Cachetest${RUN.replace(/\d/g, "q")}`;

function chunk(source, text, state = "OH") {
  return {
    id: crypto.randomUUID(),
    source,
    text,
    parsedType: "text",
    county: COUNTY,
    state,
    chunkIndex: 0,
    chunkCount: 1,
    embedding: [1, 0, 0],
    createdAt: "2026-11-01T00:00:00.000Z",
  };
}

async function search(prompt, state = "OH") {
  const req = new EventEmitter();
  req.headers = {};
  let emitted = false;
  req.on("newListener", (event) => {
    if (event !== "end" || emitted) return;
    emitted = true;
    setImmediate(() => {
      req.emit("data", Buffer.from(JSON.stringify({ prompt, county: COUNTY, state })));
      req.emit("end");
    });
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
    },
  };
  await postSearch(req, res);
  return res;
}

test.after(async () => {
  await db.ready;
  await db.prepare("DELETE FROM upload_chunks WHERE county = ?").run(COUNTY);
  await db.pool.end();
  if (REDIS_URL) {
    const { createClient } = require("redis");
    const cleanup = createClient({ url: REDIS_URL });
    await cleanup.connect();
    const keys = await cleanup.keys(`cwtest:${RUN}:*`);
    if (keys.length) await cleanup.del(keys);
    await cleanup.close();
  }
  await searchCache.close();
});

test("with Redis unreachable, the cache is a fast no-op", async () => {
  process.env.REDIS_URL = "redis://127.0.0.1:1";
  const started = Date.now();
  const entry = await searchCache.lookup({ county: COUNTY, state: "OH", prompt: "hours" });
  assert.equal(entry.hit, null);
  assert.equal(await entry.store({ result: "x" }), false);
  assert.equal(await searchCache.invalidateCounty(COUNTY, "OH"), false);
  assert.ok(Date.now() - started < 100, "never waits on a dead Redis");
  await searchCache.close();
  if (REDIS_URL) process.env.REDIS_URL = REDIS_URL;
  else delete process.env.REDIS_URL;
});

test("normalizeQuery ignores case, punctuation and spacing", () => {
  assert.equal(
    searchCache.normalizeQuery("  What are the  COURTHOUSE hours?? "),
    searchCache.normalizeQuery("what are the courthouse hours"),
  );
});

test("popular queries are cached per county and invalidated by new documents", { skip: !REDIS_URL && "REDIS_URL not set" }, async () => {
  assert.ok(await searchCache.ready(), "Redis should be reachable at REDIS_URL");
  await insertChunks([
    chunk("Courthouse Hours 2019.txt", "courthouse hours are 9am to 4pm on weekdays"),
    chunk("Courthouse Hours 2026.txt", "courthouse hours are 8am to 5pm on weekdays"),
  ]);

  // 1st ask: not popular yet, so nothing is stored.
  const first = await search("What are the courthouse hours?");
  assert.equal(first.statusCode, 200, JSON.stringify(first.body));
  assert.equal(first.headers["x-cache"], "MISS");
  // Recency bias: the 2026 document is the top source, and the model is told
  // each source's date.
  assert.equal(first.body.sources[0].source, "Courthouse Hours 2026.txt");
  assert.equal(first.body.sources[0].documentDate, "2026-07-01");
  assert.match(generated[0], /\[Source: Courthouse Hours 2026\.txt \| Date: 2026-07-01\]/);

  // 2nd ask reaches the popularity threshold and is stored; 3rd is served
  // from Redis without calling Gemini, even with different formatting.
  const second = await search("what are the courthouse hours");
  assert.equal(second.headers["x-cache"], "MISS");
  const third = await search("WHAT are the courthouse   hours!");
  assert.equal(third.headers["x-cache"], "HIT");
  assert.deepEqual(third.body, second.body);
  assert.equal(generated.length, 2);

  // Same county name in another state is a different county with its own cache.
  await insertChunks([chunk("PA Hours.txt", "courthouse hours are 7am to 3pm", "PA")]);
  const otherState = await search("what are the courthouse hours", "PA");
  assert.equal(otherState.headers["x-cache"], "MISS");
  assert.equal(otherState.body.sources[0].source, "PA Hours.txt");

  // A PA upload must not have invalidated Ohio's cache...
  assert.equal((await search("what are the courthouse hours")).headers["x-cache"], "HIT");

  // ...but a new Ohio document does, so the next answer is recomputed.
  await insertChunks([chunk("Courthouse Hours 2026-11-20.txt", "new courthouse hours are 8am to 6pm")]);
  const afterUpload = await search("what are the courthouse hours");
  assert.equal(afterUpload.headers["x-cache"], "MISS");
  assert.equal(afterUpload.body.sources[0].source, "Courthouse Hours 2026-11-20.txt");
  // Still popular, so the fresh answer is cached right away.
  assert.equal((await search("what are the courthouse hours")).headers["x-cache"], "HIT");

  // Deleting a document invalidates too.
  await deleteChunksBySource("Courthouse Hours 2026-11-20.txt", COUNTY, "OH");
  const afterDelete = await search("what are the courthouse hours");
  assert.equal(afterDelete.headers["x-cache"], "MISS");
  assert.ok(!afterDelete.body.sources.some((s) => s.source === "Courthouse Hours 2026-11-20.txt"));
});

test("one-off queries are never cached", { skip: !REDIS_URL && "REDIS_URL not set" }, async () => {
  const before = generated.length;
  const res = await search("is there a dog park near the courthouse");
  assert.equal(res.headers["x-cache"], "MISS");
  assert.equal(generated.length, before + 1);
  const { createClient } = require("redis");
  const inspect = createClient({ url: REDIS_URL });
  await inspect.connect();
  const stored = await inspect.keys(`cwtest:${RUN}:res:*`);
  await inspect.close();
  // Only the popular courthouse-hours answers (one per document version) exist.
  assert.ok(stored.length > 0);
  const hash = crypto
    .createHash("sha256")
    .update(searchCache.normalizeQuery("is there a dog park near the courthouse"))
    .digest("hex");
  assert.ok(!stored.some((key) => key.endsWith(hash)));
});
