const { GoogleGenerativeAI } = require("@google/generative-ai");

// One model, pinned. Vectors from different models live in different spaces
// (and often have different lengths), so silently falling back to another
// model would make new chunks unsearchable against existing ones. Changing
// EMBEDDING_MODEL means re-embedding everything (npm run backfill:embeddings).
const EMBEDDING_MODEL =
  (process.env.EMBEDDING_MODEL || "").trim() || "gemini-embedding-001";
// Must match the Milvus collection's vector dim (milvusClient.js reads this).
const EMBEDDING_DIM = Number(process.env.EMBEDDING_DIM || "3072");
const EMBEDDING_MAX_CHARS = 8000;

let cachedModel = null;

function getEmbeddingModel() {
  if (cachedModel) {
    return cachedModel;
  }

  if (!process.env.GEMINI_API_KEY) {
    throw new Error("Missing GEMINI_API_KEY for embeddings");
  }

  cachedModel = new GoogleGenerativeAI(
    process.env.GEMINI_API_KEY,
  ).getGenerativeModel({ model: EMBEDDING_MODEL });
  return cachedModel;
}

async function embedText(text, maxChars = EMBEDDING_MAX_CHARS) {
  const input = String(text || "").slice(0, maxChars);
  if (!input.trim()) {
    return null;
  }

  let values;
  try {
    const response = await getEmbeddingModel().embedContent(input);
    values = response?.embedding?.values;
  } catch (error) {
    throw new Error(
      `Embedding request failed (${EMBEDDING_MODEL}): ${error?.message || "Unknown embedding error"}`,
    );
  }

  if (!Array.isArray(values) || values.length === 0) {
    throw new Error(`Embedding provider returned an empty vector (${EMBEDDING_MODEL})`);
  }

  if (values.length !== EMBEDDING_DIM) {
    throw new Error(
      `Embedding model ${EMBEDDING_MODEL} returned ${values.length} dimensions but EMBEDDING_DIM is ${EMBEDDING_DIM}; set EMBEDDING_DIM to match`,
    );
  }

  return values;
}

async function mapWithConcurrency(items, concurrency, worker) {
  const safeConcurrency = Math.max(1, Number(concurrency) || 1);
  const queue = [...items];

  const runners = Array.from(
    { length: Math.min(safeConcurrency, queue.length) },
    async () => {
      while (queue.length > 0) {
        const item = queue.shift();
        if (item) {
          await worker(item);
        }
      }
    },
  );

  await Promise.all(runners);
}

async function attachEmbeddings(records, options = {}) {
  const {
    textField = "text",
    embeddingField = "embedding",
    concurrency = 4,
    maxChars = EMBEDDING_MAX_CHARS,
  } = options;

  await mapWithConcurrency(records, concurrency, async (record) => {
    record[embeddingField] = await embedText(record[textField], maxChars);
  });

  return records;
}

function cosineSimilarity(a, b) {
  if (
    !Array.isArray(a) ||
    !Array.isArray(b) ||
    a.length === 0 ||
    b.length === 0 ||
    a.length !== b.length
  ) {
    return -1;
  }

  let dot = 0;
  let normA = 0;
  let normB = 0;

  for (let i = 0; i < a.length; i += 1) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }

  if (normA === 0 || normB === 0) {
    return -1;
  }

  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

module.exports = {
  EMBEDDING_MODEL,
  EMBEDDING_DIM,
  EMBEDDING_MAX_CHARS,
  embedText,
  mapWithConcurrency,
  attachEmbeddings,
  cosineSimilarity,
};
