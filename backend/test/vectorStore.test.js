const test = require("node:test");
const assert = require("node:assert/strict");

// Load vectorStore against a stubbed milvusClient so no Milvus is needed.
function loadVectorStore({ enabled = true, ready = true } = {}) {
  const calls = { delete: [], search: [] };
  const fakeClient = {
    async delete(args) {
      calls.delete.push(args);
    },
    async search(args) {
      calls.search.push(args);
      return { results: [{ chunk_id: "c1", score: 0.9, source: "a.pdf" }] };
    },
  };

  const milvusPath = require.resolve("../src/lib/milvusClient");
  const storePath = require.resolve("../src/lib/vectorStore");
  delete require.cache[storePath];
  require.cache[milvusPath] = {
    id: milvusPath,
    filename: milvusPath,
    loaded: true,
    exports: {
      COLLECTION_NAME: "county_chunks",
      isMilvusEnabled: () => enabled,
      ensureCollection: async () => ready,
      getClient: () => (enabled ? fakeClient : null),
    },
  };

  const store = require(storePath);
  delete require.cache[milvusPath];
  delete require.cache[storePath];
  return { store, calls };
}

test("deleteChunks deletes by primary key without throwing", async () => {
  const { store, calls } = loadVectorStore();
  await store.deleteChunks(["id-1", 'id-"2']);

  assert.equal(calls.delete.length, 1);
  assert.equal(
    calls.delete[0].filter,
    'chunk_id in ["id-1", "id-\\"2"]',
  );
});

test("deleteChunks batches large id lists", async () => {
  const { store, calls } = loadVectorStore();
  const ids = Array.from({ length: 1201 }, (_, i) => `id-${i}`);
  await store.deleteChunks(ids);

  assert.equal(calls.delete.length, 3);
});

test("searchByVector returns null when Milvus is disabled or not ready", async () => {
  const disabled = loadVectorStore({ enabled: false });
  assert.equal(
    await disabled.store.searchByVector([0.1, 0.2], { county: "x", state: "NY" }),
    null,
  );

  const notReady = loadVectorStore({ ready: false });
  assert.equal(
    await notReady.store.searchByVector([0.1, 0.2], { county: "x", state: "NY" }),
    null,
  );
});

test("searchByVector returns hits when Milvus is available", async () => {
  const { store, calls } = loadVectorStore();
  const hits = await store.searchByVector([0.1, 0.2], {
    county: "Erie",
    state: "ny",
  });

  assert.deepEqual(hits, [{ chunkId: "c1", score: 0.9, source: "a.pdf" }]);
  assert.equal(calls.search[0].filter, 'county == "erie" && state == "NY"');
});

