require("dotenv").config();
const { GoogleGenerativeAI } = require("@google/generative-ai");
const { embedText, cosineSimilarity } = require("../lib/embeddings");
const { searchByVector: milvusSearch } = require("../lib/vectorStore");
const { readChunks } = require("../lib/uploadStore");
const helperController = require("./helperController");
const { normalizeCounty, isRegisteredState } = require("../lib/countyRegistry");
const db = require("../lib/db");
const { applyRecencyBias, formatDate } = require("../lib/recency");
const searchCache = require("../lib/searchCache");

const genAi = new GoogleGenerativeAI(process.env.GEMINI_API_KEY);
const MAX_JSON_BYTES = 1 * 1024 * 1024;
// Retrieval: BM25 (lexical) and cosine (vector) each produce a ranked list,
// fused with reciprocal rank fusion. RRF only uses rank, so the two scales
// never get added together; whether a chunk is relevant at all is decided
// separately, by the absolute thresholds below.
const RRF_K = 60;
const MAX_LEXICAL = 10;
const MAX_VECTOR = 10;
const VECTOR_RRF_WEIGHT = 1;
const LEXICAL_RRF_WEIGHT = 1;
const BM25_K1 = 1.2;
const BM25_B = 0.75;
// A chunk is evidence only if it clears at least one of these. Calibrated on
// gemini-embedding-001 against county documents: on-topic questions scored
// 0.60-0.76, off-topic ones 0.49-0.51. Re-check if EMBEDDING_MODEL changes.
const MIN_VECTOR_SIMILARITY = Number(
  process.env.SEARCH_MIN_VECTOR_SIMILARITY || "0.55",
);
// Share of the question's content words (stopwords removed) found in a chunk,
// and, for questions with several content words, at least this many of them:
// one incidental shared word ("capital" in a budget) is not a match.
const MIN_LEXICAL_COVERAGE = Number(
  process.env.SEARCH_MIN_LEXICAL_COVERAGE || "0.5",
);
const MIN_LEXICAL_MATCHED_TERMS = 2;
const MAX_EVIDENCE_CHUNKS = 8;
const MAX_EVIDENCE_PER_SOURCE = 3;

// Determines whether this request came through an embed widget and, if so,
// what state/county (if any) that embed origin is currently authorized for.
//
// A request with no X-Embed-Referrer header is not from an embed at all, so
// isEmbed is false and no restriction applies. A request WITH that header
// must resolve to an active (non-revoked) embed_origins row: an unknown,
// malformed, or revoked origin fails closed (restriction: null, but
// isEmbed: true) rather than silently granting unrestricted access — the
// caller is responsible for rejecting the request when isEmbed is true but
// restriction is null.
async function resolveEmbedAccess(req) {
  const referrer = String(req.headers["x-embed-referrer"] || "").trim();
  if (!referrer) {
    return { isEmbed: false, restriction: null };
  }

  let origin;
  try {
    origin = new URL(referrer).origin;
  } catch {
    return { isEmbed: true, restriction: null };
  }

  const restriction = await db
    .prepare(
      "SELECT state, county FROM embed_origins WHERE origin = ? AND revoked = FALSE",
    )
    .get(origin);

  return { isEmbed: true, restriction: restriction || null };
}

function tokenize(text) {
  return (text || "")
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)
    .map((token) => {
      if (token.length > 4 && token.endsWith("ies")) {
        return `${token.slice(0, -3)}y`;
      }
      if (token.length > 3 && token.endsWith("s")) {
        return token.slice(0, -1);
      }
      return token;
    })
    .filter(Boolean);
}

// Function words that match almost every chunk and say nothing about topic.
const STOPWORDS = new Set(
  (
    "a about also an and any are as at be been but by can could did do doe " +
    "does for from " +
    "get had ha has have how i if in into is it its many me more much my " +
    "no not of on or " +
    "our please should so some than that the their them there these they thi " +
    "this to u us wa was we were what when where which who whom why will " +
    "with would you your"
  ).split(" "),
);

function contentTokens(text) {
  return tokenize(text).filter(
    (token) => token.length > 1 && !STOPWORDS.has(token),
  );
}

function recordSearchText(record) {
  return `${record.source || ""} ${record.text || ""}`;
}

function promptTermsCoverage(promptTerms, recordTokenSet) {
  if (promptTerms.length === 0) {
    return 0;
  }
  let matched = 0;
  for (const term of promptTerms) {
    if (recordTokenSet.has(term)) {
      matched += 1;
    }
  }
  return matched / promptTerms.length;
}

// Okapi BM25 over the county's chunks. Unlike a raw overlap count it doesn't
// reward long chunks for repeating a word, and rare terms ("deed") outweigh
// common ones ("county").
function rankByBm25(records, prompt, max = 5) {
  const promptTerms = [...new Set(contentTokens(prompt))];
  if (promptTerms.length === 0 || records.length === 0) {
    return [];
  }

  const docs = records.map((record) => {
    const tokens = contentTokens(recordSearchText(record));
    const tf = new Map();
    for (const token of tokens) {
      tf.set(token, (tf.get(token) || 0) + 1);
    }
    return { record, tf, length: tokens.length };
  });

  const avgLength =
    docs.reduce((sum, doc) => sum + doc.length, 0) / docs.length || 1;
  const idf = new Map(
    promptTerms.map((term) => {
      const df = docs.filter((doc) => doc.tf.has(term)).length;
      return [term, Math.log(1 + (docs.length - df + 0.5) / (df + 0.5))];
    }),
  );

  return docs
    .map(({ record, tf, length }) => {
      let score = 0;
      let matched = 0;
      for (const term of promptTerms) {
        const freq = tf.get(term) || 0;
        if (freq === 0) {
          continue;
        }
        matched += 1;
        score +=
          (idf.get(term) * freq * (BM25_K1 + 1)) /
          (freq + BM25_K1 * (1 - BM25_B + (BM25_B * length) / avgLength));
      }
      return { record, score, coverage: matched / promptTerms.length };
    })
    .filter((item) => item.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, max);
}

async function embedPrompt(prompt) {
  return embedText(prompt);
}

function rankByVector(records, queryEmbedding, max = 5) {
  if (!queryEmbedding) {
    return [];
  }

  return records
    .map((record) => ({
      record,
      score: cosineSimilarity(record.embedding, queryEmbedding),
    }))
    .filter((item) => item.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, max);
}

function isRelevant(match, promptTermCount) {
  if (match.vectorScore >= MIN_VECTOR_SIMILARITY) {
    return true;
  }
  const matchedTerms = Math.round(match.promptCoverage * promptTermCount);
  return (
    match.promptCoverage >= MIN_LEXICAL_COVERAGE &&
    matchedTerms >= Math.min(MIN_LEXICAL_MATCHED_TERMS, promptTermCount)
  );
}

/**
 * Fuse the two ranked lists with weighted reciprocal rank fusion, then drop
 * anything that clears neither relevance threshold. Returns [] when nothing
 * is relevant, which the caller answers with "I do not have that information".
 */
function fuseMatches(vectorMatches, lexicalMatches, prompt, max = 5, now = Date.now()) {
  const promptTerms = [...new Set(contentTokens(prompt))];
  const fused = new Map();

  const entryFor = (record) => {
    const key = String(record.id);
    if (!fused.has(key)) {
      fused.set(key, {
        record,
        score: 0,
        vectorScore: 0,
        lexicalScore: 0,
        promptCoverage: null,
      });
    }
    return fused.get(key);
  };

  vectorMatches.forEach((match, rank) => {
    const entry = entryFor(match.record);
    entry.score += VECTOR_RRF_WEIGHT / (RRF_K + rank + 1);
    entry.vectorScore = Math.max(entry.vectorScore, match.score || 0);
  });

  lexicalMatches.forEach((match, rank) => {
    const entry = entryFor(match.record);
    entry.score += LEXICAL_RRF_WEIGHT / (RRF_K + rank + 1);
    entry.lexicalScore = Math.max(entry.lexicalScore, match.score || 0);
    entry.promptCoverage = match.coverage ?? null;
  });

  for (const entry of fused.values()) {
    if (entry.promptCoverage === null) {
      // Vector-only hit: work out its word coverage for the relevance gate.
      entry.promptCoverage = promptTermsCoverage(
        promptTerms,
        new Set(contentTokens(recordSearchText(entry.record))),
      );
    }
  }

  // Relevance is judged before the recency bias, so freshness only reorders
  // chunks that already qualify as evidence; it never lets in a weak one.
  const relevant = Array.from(fused.values()).filter((entry) =>
    isRelevant(entry, promptTerms.length),
  );
  applyRecencyBias(relevant, now);

  return relevant
    .sort(
      (a, b) =>
        b.score - a.score ||
        b.promptCoverage - a.promptCoverage ||
        b.vectorScore - a.vectorScore,
    )
    .slice(0, max);
}

async function rankVectorWithMilvus(records, queryEmbedding, county, state, max) {
  let hits;
  try {
    hits = await milvusSearch(queryEmbedding, { county, state }, max);
  } catch (error) {
    console.error("[vectorStore] search failed, using in-memory scan:", error?.message);
    hits = null;
  }

  // Milvus disabled, unreachable or erroring: scan the county's chunks here.
  if (hits === null) {
    return rankByVector(records, queryEmbedding, max);
  }

  const recordMap = new Map(records.map((r) => [String(r.id), r]));
  return hits
    .map((hit) => ({ record: recordMap.get(hit.chunkId), score: hit.score }))
    .filter((item) => item.record !== undefined);
}

async function rankHybrid(records, prompt, max = 5, { county, state } = {}) {
  const lexicalMatches = rankByBm25(records, prompt, MAX_LEXICAL * 2);

  // If embedding fails, search degrades to lexical-only rather than erroring.
  let vectorMatches = [];
  try {
    const queryEmbedding = await embedPrompt(prompt);
    vectorMatches =
      county && state
        ? await rankVectorWithMilvus(
          records,
          queryEmbedding,
          county,
          state,
          MAX_VECTOR * 2,
        )
        : rankByVector(records, queryEmbedding, MAX_VECTOR * 2);
  } catch (error) {
    console.error("[search] query embedding failed, lexical only:", error?.message);
  }

  return fuseMatches(vectorMatches, lexicalMatches, prompt, max);
}

function selectTopChunksPerSource(
  matches,
  maxPerSource = MAX_EVIDENCE_PER_SOURCE,
  maxTotal = MAX_EVIDENCE_CHUNKS
) {
  const selected = [];
  const countsBySource = new Map();

  for (const match of matches) {
    const record = match.record || match;
    const sourceKey = String(record?.source || "").trim().toLowerCase();
    if (!sourceKey) {
      continue;
    }

    const currentCount = countsBySource.get(sourceKey) || 0;
    if (currentCount >= maxPerSource) {
      continue;
    }

    countsBySource.set(sourceKey, currentCount + 1);
    selected.push(match);

    if (selected.length >= maxTotal) {
      break;
    }
  }

  return selected;
}

function buildEvidenceItems(matches) {
  return matches.map((match, index) => {
    const record = match.record || match;
    const chunkIndex = Number.isFinite(Number(record.chunkIndex))
      ? Number(record.chunkIndex)
      : null;
    const chunkCount = Number.isFinite(Number(record.chunkCount))
      ? Number(record.chunkCount)
      : null;

    return {
      citationId: index + 1,
      score: Number(match.score || 0),
      source: String(record.source || "Unknown source"),
      chunkId: String(record.id || ""),
      documentId: String(record.documentId || "") || null,
      originalFileName:
        String(record.originalFileName || record.source || "") || null,
      parsedType: record.parsedType || null,
      documentDate: formatDate(match.documentDate),
      videoId: record.videoId || null,
      chunkIndex,
      chunkCount,
      text: String(record.text || ""),
      record,
    };
  });
}

function findPdfDocumentBySource(records, sourceName) {
  const normalizedSource = String(sourceName || "").trim().toLowerCase();
  if (!normalizedSource) {
    return null;
  }

  return (
    records.find(
      (item) =>
        item?.parsedType === "pdf" &&
        String(item?.source || "").trim().toLowerCase() === normalizedSource &&
        String(item?.documentId || "").trim() &&
        typeof item?.originalStoredPath === "string"
    ) || null
  );
}

function formatTranscriptTimestamp(seconds) {
  if (!Number.isFinite(Number(seconds))) {
    return null;
  }

  const totalSeconds = Math.max(0, Math.floor(Number(seconds)));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor(totalSeconds / 60);
  const minuteWithinHour = Math.floor((totalSeconds % 3600) / 60);
  const remainingSeconds = totalSeconds % 60;
  if (hours > 0) {
    return `${String(hours).padStart(2, "0")}:${String(minuteWithinHour).padStart(2, "0")}:${String(remainingSeconds).padStart(2, "0")}`;
  }
  return `${String(minutes).padStart(2, "0")}:${String(remainingSeconds).padStart(2, "0")}`;
}

function normalizeSegmentStartScale(segments) {
  const starts = segments
    .map((segment) => Number(segment?.start))
    .filter((start) => Number.isFinite(start));

  if (starts.length === 0) {
    return segments;
  }

  const divisibleByThousandCount = starts.filter(
    (start) => Number.isInteger(start) && Math.abs(start) % 1000 === 0
  ).length;
  const maxStart = Math.max(...starts);
  const avgStart = starts.reduce((sum, value) => sum + value, 0) / starts.length;
  const isLikelyMilliseconds =
    maxStart >= 1000 &&
    (divisibleByThousandCount / starts.length >= 0.25 ||
      maxStart > 24 * 60 * 60 ||
      avgStart > 2 * 60 * 60);

  if (!isLikelyMilliseconds) {
    return segments;
  }

  return segments.map((segment) => ({
    ...segment,
    start: Number.isFinite(Number(segment?.start))
      ? Number(segment.start) / 1000
      : segment.start,
  }));
}

function buildVideoTranscriptTimestampLink(item, answerText) {
  if (!item || String(item?.parsedType || "").toLowerCase() !== "whisper_transcript") {
    return null;
  }

  const structuredSegments = Array.isArray(item?.record?.structured?.segments)
    ? item.record.structured.segments
    : [];
  const scaledSegments = normalizeSegmentStartScale(structuredSegments);
  const normalizedSegments = scaledSegments
    .filter(
      (segment) =>
        Number.isFinite(Number(segment?.start)) &&
        String(segment?.text || "").trim()
    )
    .map((segment) => ({
      start: Number(segment.start),
      text: String(segment.text || "").trim(),
    }));

  if (normalizedSegments.length === 0) {
    return null;
  }

  const answerTokens = new Set(
    tokenize(answerText).filter((token) => token.length > 2)
  );

  const scoredSegments = normalizedSegments
    .map((segment) => {
      const segmentTokens = tokenize(segment.text);
      let overlap = 0;
      for (const token of segmentTokens) {
        if (answerTokens.has(token)) {
          overlap += 1;
        }
      }

      return {
        ...segment,
        overlap,
      };
    })
    .sort((a, b) => {
      if (b.overlap !== a.overlap) {
        return b.overlap - a.overlap;
      }
      return a.start - b.start;
    });

  const topSegments = scoredSegments
    .slice(0, 3)
    .sort((a, b) => a.start - b.start)
    .map((segment) => ({
      start: segment.start,
      text: segment.text,
    }));

  const primarySegment = scoredSegments[0] || topSegments[0];
  const startSeconds = Number(primarySegment?.start ?? null);
  if (!Number.isFinite(startSeconds)) {
    return null;
  }

  const videoId = String(item?.record?.metadata?.videoId || item?.videoId || "").trim();

  return {
    timestamp: formatTranscriptTimestamp(startSeconds),
    timestampSeconds: Math.floor(startSeconds),
    transcriptSnippet: primarySegment?.text || null,
    transcriptSegments: topSegments,
    videoId: videoId || null,
  };
}

async function getSearch(req, res) {
  res.statusCode = 200;
  res.setHeader("Content-Type", "application/json");
  res.end(
    JSON.stringify({ message: "POST /search to query your county uploads" })
  );
}

async function postSearch(req, res) {
  try {
    const parsed = await helperController.parseJsonBody(req, MAX_JSON_BYTES);
    const prompt = parsed.prompt;
    const county = normalizeCounty(parsed.county);
    const state = String(parsed.state || "").trim();

    if (!prompt) {
      res.statusCode = 400;
      res.end(JSON.stringify({ error: "Prompt is required" }));
      return;
    }

    if (!county) {
      res.statusCode = 400;
      res.end(
        JSON.stringify({ error: "No county is associated with your account" })
      );
      return;
    }

    if (!state) {
      res.statusCode = 400;
      res.end(JSON.stringify({ error: "State is required" }));
      return;
    }

    if (!(await isRegisteredState(state))) {
      res.statusCode = 400;
      res.end(JSON.stringify({ error: "Please select a valid state" }));
      return;
    }

    const embedAccess = await resolveEmbedAccess(req);
    if (embedAccess.isEmbed) {
      const restriction = embedAccess.restriction;
      if (
        !restriction ||
        restriction.state !== state ||
        normalizeCounty(restriction.county) !== county
      ) {
        res.statusCode = 403;
        res.end(
          JSON.stringify({
            error: "This embed is not authorized to search that county",
          })
        );
        return;
      }
    }

    if (!process.env.GEMINI_API_KEY) {
      res.statusCode = 500;
      res.end(JSON.stringify({ error: "Missing GEMINI_API_KEY" }));
      return;
    }

    // Popular questions in this county are answered from Redis when the
    // county's documents haven't changed since the answer was computed.
    const cacheEntry = await searchCache.lookup({ county, state, prompt });
    if (cacheEntry.hit) {
      res.setHeader("X-Cache", "HIT");
      res.statusCode = 200;
      res.end(JSON.stringify(cacheEntry.hit));
      return;
    }
    const respond = async (body) => {
      await cacheEntry.store(body);
      res.setHeader("X-Cache", "MISS");
      res.statusCode = 200;
      res.end(JSON.stringify(body));
    };

    const countyUploads = await readChunks({ county, state });
    const rankedMatches = await rankHybrid(countyUploads, prompt, MAX_VECTOR, {
      county,
      state,
    });

    // rankHybrid already dropped everything below the relevance thresholds
    // (judged before the recency bias).
    if (rankedMatches.length === 0) {
      await respond({
        result: "I do not have that information.",
        sources: [],
      });
      return;
    }

    const evidenceMatches = selectTopChunksPerSource(rankedMatches);
    const evidenceItems = buildEvidenceItems(evidenceMatches);

    const model = genAi.getGenerativeModel({
      model: "gemini-2.5-flash",
      systemInstruction: `You are an expert assistant tasked with rewriting and summarizing source text into clean, professional, and completely original phrasing.

    CRITICAL RULES:
    1. STRICT PARAPHRASING: You must completely rephrase the information using your own words, sentence structures, and vocabulary. Never copy blocks of text directly from the source. 
    2. FACTUAL RIGOR: Remain 100% faithful to the facts in the provided context. Do not invent details or bring in outside knowledge.
    3. FALLBACK: If the context does not contain information to answer the prompt, reply exactly: "I do not have that information."
    4. STYLE: Present the summary in a professional, objective tone.
    5. RECENCY: Sources are listed with dates. When sources disagree or an item has been updated (fees, budgets, schedules, officials, ordinances), give the information from the most recent source and say which date it is as of. Mention older information only when it is clearly still relevant, and label it as older.`,
      generationConfig: {
        temperature: 0.4,
      },
    });

    const contextText = evidenceItems
      .map(
        (item) =>
          `[Source: ${item.source}${item.documentDate ? ` | Date: ${item.documentDate}` : ""}]\n${item.text}`,
      )
      .join("\n\n");
    const groundedPrompt = `Context:\n${contextText}\n\nQuestion: ${prompt}`;

    const result = await model.generateContent(groundedPrompt);
    const resultText = result.response.text();

    const responseSources = evidenceItems.map((item, index) => {
      const fallback =
        item.documentId
          ? item
          : findPdfDocumentBySource(countyUploads, item.source);
      const videoTimestampLink =
        index === 0
          ? buildVideoTranscriptTimestampLink(item, resultText)
          : null;

      return {
        id: item.chunkId,
        source: item.source,
        documentId: fallback?.documentId || item.documentId || null,
        originalFileName:
          fallback?.originalFileName ||
          item.originalFileName ||
          item.source ||
          null,
        parsedType: item.parsedType || null,
        documentDate: item.documentDate,
        ...(videoTimestampLink
          ? {
            timestamp: videoTimestampLink.timestamp,
            timestampSeconds: videoTimestampLink.timestampSeconds,
            transcriptSnippet: videoTimestampLink.transcriptSnippet,
            transcriptSegments: videoTimestampLink.transcriptSegments,
            videoId: videoTimestampLink.videoId,
          }
          : {}),
      };
    });

    await respond({
      result: resultText,
      sources: responseSources,
    });
  } catch (error) {
    res.statusCode = error.message === "Payload too large" ? 413 : 400;
    res.end(JSON.stringify({ error: error.message || "Bad Request" }));
  }
}

module.exports = {
  getSearch,
  postSearch,
  rankByBm25,
  fuseMatches,
  rankHybrid,
  MIN_VECTOR_SIMILARITY,
  buildVideoTranscriptTimestampLink,
  findPdfDocumentBySource,
  resolveEmbedAccess,
};