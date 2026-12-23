/**
 * vectorStore.js
 *
 * Thin abstraction over Milvus for insert / ANN search / delete.
 * All callers should use this module rather than touching milvusClient directly.
 */

const {
  getClient,
  ensureCollection,
  COLLECTION_NAME,
  isMilvusEnabled,
} = require("./milvusClient");

const DEFAULT_TOP_K = 10;
const DEFAULT_EF = 64;
const DELETE_BATCH_SIZE = 500;

/**
 * Upsert a single chunk's vector into Milvus.
 *
 * @param {{
 *   chunkId: string,
 *   county: string,
 *   state: string,
 *   source: string,
 *   embedding: number[]
 * }} chunk
 * @returns {Promise<void>}
 */
async function upsertChunk({ chunkId, county, state, source, embedding }) {
  if (!Array.isArray(embedding) || embedding.length === 0) {
    return;
  }

  if (!isMilvusEnabled()) {
    return;
  }

  const ready = await ensureCollection();
  if (!ready) {
    return;
  }

  const milvus = getClient();
  if (!milvus) {
    return;
  }

  // Milvus upsert will insert-or-replace based on primary key (chunk_id)
  await milvus.upsert({
    collection_name: COLLECTION_NAME,
    data: [
      {
        chunk_id: String(chunkId),
        county: String(county || "").toLowerCase(),
        state: String(state || "").toUpperCase(),
        source: String(source || "").slice(0, 512),
        embedding,
      },
    ],
  });
}

/**
 * Upsert many chunks in a single batched call (more efficient for backfill).
 *
 * @param {Array<{ chunkId: string, county: string, state: string, source: string, embedding: number[] }>} chunks
 * @param {number} [batchSize=200]
 * @returns {Promise<{ inserted: number, skipped: number }>}
 */
async function upsertChunks(chunks, batchSize = 200) {
  if (!isMilvusEnabled()) {
    return { inserted: 0, skipped: chunks.length };
  }

  const valid = chunks.filter(
    (c) => Array.isArray(c.embedding) && c.embedding.length > 0,
  );
  if (valid.length === 0) {
    return { inserted: 0, skipped: chunks.length };
  }

  const ready = await ensureCollection();
  if (!ready) {
    return { inserted: 0, skipped: chunks.length };
  }

  const milvus = getClient();
  if (!milvus) {
    return { inserted: 0, skipped: chunks.length };
  }

  let inserted = 0;

  for (let i = 0; i < valid.length; i += batchSize) {
    const batch = valid.slice(i, i + batchSize).map((c) => ({
      chunk_id: String(c.chunkId),
      county: String(c.county || "").toLowerCase(),
      state: String(c.state || "").toUpperCase(),
      source: String(c.source || "").slice(0, 512),
      embedding: c.embedding,
    }));

    await milvus.upsert({ collection_name: COLLECTION_NAME, data: batch });
    inserted += batch.length;
  }

  return { inserted, skipped: chunks.length - valid.length };
}

/**
 * ANN vector search filtered by county and state.
 *
 * @param {number[]} queryEmbedding
 * @param {{ county: string, state: string }} filter
 * @param {number} [topK]
 * @returns {Promise<Array<{ chunkId: string, score: number, source: string }> | null>}
 *   null when Milvus is disabled or unreachable.
 */
async function searchByVector(
  queryEmbedding,
  { county, state },
  topK = DEFAULT_TOP_K,
) {
  if (!Array.isArray(queryEmbedding) || queryEmbedding.length === 0) {
    return [];
  }

  // null (not []) means "Milvus can't answer": callers fall back to an
  // in-memory scan rather than treating it as "no similar chunks".
  if (!isMilvusEnabled()) {
    return null;
  }

  const ready = await ensureCollection();
  if (!ready) {
    return null;
  }

  const milvus = getClient();
  if (!milvus) {
    return null;
  }

  const normalizedCounty = String(county || "").toLowerCase();
  const normalizedState = String(state || "").toUpperCase();

  // Build the boolean expression filter
  const filterParts = [];
  if (normalizedCounty) {
    filterParts.push(`county == "${normalizedCounty.replace(/"/g, '\\"')}"`);
  }
  if (normalizedState) {
    filterParts.push(`state == "${normalizedState.replace(/"/g, '\\"')}"`);
  }

  const expr = filterParts.length > 0 ? filterParts.join(" && ") : "";

  const response = await milvus.search({
    collection_name: COLLECTION_NAME,
    data: [queryEmbedding],
    anns_field: "embedding",
    limit: topK,
    filter: expr || undefined,
    output_fields: ["chunk_id", "source"],
    params: { ef: DEFAULT_EF },
  });

  const hits = response?.results ?? [];

  return hits.map((hit) => ({
    chunkId: hit.chunk_id,
    score: hit.score,
    source: hit.source,
  }));
}

/**
 * Delete vectors for a list of chunk IDs.
 *
 * @param {string[]} chunkIds
 * @returns {Promise<void>}
 */
async function deleteChunks(chunkIds) {
  if (!Array.isArray(chunkIds) || chunkIds.length === 0) {
    return;
  }

  if (!isMilvusEnabled()) {
    return;
  }

  const ready = await ensureCollection();
  if (!ready) {
    return;
  }

  const milvus = getClient();
  if (!milvus) {
    return;
  }

  // chunk_id is the primary key (a random UUID), so it alone identifies the
  // vector; callers resolve ids within the right county/state from Postgres.
  // Batched to keep the filter expression a reasonable size.
  for (let i = 0; i < chunkIds.length; i += DELETE_BATCH_SIZE) {
    const ids = chunkIds
      .slice(i, i + DELETE_BATCH_SIZE)
      .map((id) => `"${String(id).replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`);
    await milvus.delete({
      collection_name: COLLECTION_NAME,
      filter: `chunk_id in [${ids.join(", ")}]`,
    });
  }
}

module.exports = {
  upsertChunk,
  upsertChunks,
  searchByVector,
  deleteChunks,
};
