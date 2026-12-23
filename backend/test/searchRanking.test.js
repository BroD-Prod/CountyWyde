const test = require("node:test");
const assert = require("node:assert/strict");

process.env.GEMINI_API_KEY = process.env.GEMINI_API_KEY || "test";

const {
  rankByBm25,
  fuseMatches,
  MIN_VECTOR_SIMILARITY,
} = require("../src/controllers/searchControllers");

const rec = (id, text, source = `${id}.pdf`) => ({ id, text, source });

test("BM25 prefers a focused chunk over a long one that repeats filler words", () => {
  const filler = "the county and the board of the county and the ".repeat(40);
  const records = [
    rec("long", `${filler} recording fee`),
    rec("focused", "Deed recording fee is $25 for the first page."),
    rec("other", "Park hours are 8am to dusk."),
  ];

  const ranked = rankByBm25(records, "What is the deed recording fee?", 5);

  assert.equal(ranked[0].record.id, "focused");
  assert.ok(!ranked.some((m) => m.record.id === "other"));
});

test("BM25 ignores stopword-only prompts", () => {
  const records = [rec("a", "the and of to what is")];
  assert.deepEqual(rankByBm25(records, "what is the", 5), []);
});

test("BM25 reports the share of prompt terms each chunk covers", () => {
  const records = [rec("a", "deed fee"), rec("b", "deed")];
  const ranked = rankByBm25(records, "deed fee", 5);
  const byId = Object.fromEntries(ranked.map((m) => [m.record.id, m.coverage]));

  assert.equal(byId.a, 1);
  assert.equal(byId.b, 0.5);
});

test("fuseMatches drops off-topic vector hits that clear neither threshold", () => {
  const offTopic = rec("x", "Budget line items for highway department.");
  const fused = fuseMatches(
    [{ record: offTopic, score: MIN_VECTOR_SIMILARITY - 0.05 }],
    [],
    "Who won the Super Bowl?",
    5,
  );

  assert.deepEqual(fused, []);
});

test("fuseMatches keeps a strong vector hit even with no shared words", () => {
  const paraphrase = rec("p", "Employees accrue paid time off each pay period.");
  const fused = fuseMatches(
    [{ record: paraphrase, score: MIN_VECTOR_SIMILARITY + 0.1 }],
    [],
    "How many vacation days do workers get?",
    5,
  );

  assert.equal(fused.length, 1);
  assert.equal(fused[0].record.id, "p");
});

test("fuseMatches keeps a lexical-only hit that covers the prompt", () => {
  const records = [rec("f", "Fee schedule: deed recording $25.")];
  const lexical = rankByBm25(records, "deed recording fee", 5);
  const fused = fuseMatches([], lexical, "deed recording fee", 5);

  assert.equal(fused.length, 1);
  assert.equal(fused[0].promptCoverage, 1);
});

test("fuseMatches ranks a chunk found by both retrievers above single-list hits", () => {
  const both = rec("both", "deed recording fee $25");
  const vecOnly = rec("vec", "fees for documents filed with the recorder");
  const lexOnly = rec("lex", "deed recording fee table appendix");
  const vector = [
    { record: vecOnly, score: 0.7 },
    { record: both, score: 0.68 },
  ];
  const lexical = [
    { record: lexOnly, score: 3, coverage: 1 },
    { record: both, score: 2.9, coverage: 1 },
  ];

  const fused = fuseMatches(vector, lexical, "deed recording fee", 5);

  assert.equal(fused[0].record.id, "both");
  assert.equal(fused.length, 3);
});

test("fuseMatches scores by rank only, so raw score scales can't dominate", () => {
  const a = rec("a", "deed");
  const b = rec("b", "deed");
  // Huge BM25 value for b must not beat a's better combined rank.
  const fused = fuseMatches(
    [{ record: a, score: 0.9 }, { record: b, score: 0.6 }],
    [{ record: a, score: 1, coverage: 1 }, { record: b, score: 1e6, coverage: 1 }],
    "deed",
    5,
  );

  assert.equal(fused[0].record.id, "a");
});

test("fuseMatches rejects a lexical hit sharing just one word of a multi-word question", () => {
  const records = [rec("b", "Capital projects fund appropriations for 2026.")];
  const lexical = rankByBm25(records, "What is the capital of France?", 5);
  assert.equal(lexical.length, 1);

  const fused = fuseMatches([], lexical, "What is the capital of France?", 5);
  assert.deepEqual(fused, []);
});

test("fuseMatches accepts a single-word question that the chunk contains", () => {
  const records = [rec("f", "Fee schedule for the recorder's office.")];
  const lexical = rankByBm25(records, "fees", 5);
  assert.equal(fuseMatches([], lexical, "fees", 5).length, 1);
});
