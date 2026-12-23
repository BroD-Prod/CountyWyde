require("dotenv").config();
const { embedText, mapWithConcurrency } = require("../lib/embeddings");
const { readChunks, updateChunkEmbedding } = require("../lib/uploadStore");

const EMBEDDING_CONCURRENCY = 4;
const MAX_ATTEMPTS = 5;

function isRetryable(error) {
  const message = String(error?.message || "").toLowerCase();
  return /429|rate|quota|resource.?exhausted|503|unavailable|timeout|fetch failed/.test(message);
}

async function embedWithRetry(text) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await embedText(text);
    } catch (error) {
      if (attempt >= MAX_ATTEMPTS || !isRetryable(error)) {
        throw error;
      }
      // Honor the API's "retry in Ns" hint (free tier resets per minute).
      const hinted = /retry in ([\d.]+)s/i.exec(String(error?.message || ""));
      const waitMs = hinted ? Number(hinted[1]) * 1000 + 1000 : 1000 * 2 ** attempt;
      await new Promise((resolve) => setTimeout(resolve, waitMs));
    }
  }
}

// Each chunk is saved as soon as it's embedded, so an interrupted run keeps
// its progress and re-running picks up only what's still missing.
async function main() {
  if (!process.env.GEMINI_API_KEY) {
    throw new Error("Missing GEMINI_API_KEY");
  }

  const all = await readChunks();
  const pending = all.filter(
    (item) => !Array.isArray(item.embedding) || item.embedding.length === 0,
  );

  if (pending.length === 0) {
    console.log("No chunks require backfill.");
    return;
  }

  console.log(`Embedding ${pending.length} of ${all.length} chunk(s)...`);

  let updated = 0;
  let skipped = 0;
  const failures = [];

  await mapWithConcurrency(pending, EMBEDDING_CONCURRENCY, async (item) => {
    try {
      const embedding = await embedWithRetry(item.text);
      if (!embedding) {
        skipped += 1; // empty text, nothing to embed
        return;
      }
      await updateChunkEmbedding(item.id, embedding, item.county, item.state);
      updated += 1;
      if (updated % 50 === 0) {
        console.log(`  ${updated} saved`);
      }
    } catch (error) {
      failures.push(`${item.source} [${item.id}]: ${String(error.message).split("\n")[0].slice(0, 200)}`);
    }
  });

  console.log(
    `Backfill complete. updated=${updated}, skipped_empty=${skipped}, failed=${failures.length}, total=${all.length}`,
  );
  if (failures.length > 0) {
    console.error(failures.slice(0, 10).join("\n"));
    process.exitCode = 1;
  }
}

main()
  .catch((error) => {
    console.error(error.message || "Backfill failed");
    process.exitCode = 1;
  })
  .finally(() => setTimeout(() => process.exit(), 100));
