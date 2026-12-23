// Unit tests for the search recency bias (no database or network needed).
require("dotenv").config();
const test = require("node:test");
const assert = require("node:assert/strict");

process.env.GEMINI_API_KEY = "test";
delete process.env.SEARCH_RECENCY_WEIGHT;
delete process.env.SEARCH_RECENCY_HALF_LIFE_DAYS;

const {
  dateFromName,
  knownDocumentDate,
  documentDate,
  applyRecencyBias,
  recencyFactor,
  formatDate,
} = require("../src/lib/recency");
const { fuseMatches } = require("../src/controllers/searchControllers");
const db = require("../src/lib/db");

test.after(async () => {
  await db.ready;
  await db.pool.end();
});

const NOW = Date.UTC(2026, 11, 1); // 2026-12-01
const day = (iso) => formatDate(dateFromName(iso, NOW));

test("dateFromName understands common county file-name formats", () => {
  assert.equal(day("2024-03-12 Agenda.pdf"), "2024-03-12");
  assert.equal(day("minutes_2024_3_5.pdf"), "2024-03-05");
  assert.equal(day("Minutes 20240312.pdf"), "2024-03-12");
  assert.equal(day("agenda 03-12-2024.pdf"), "2024-03-12");
  assert.equal(day("agenda_3.12.2024.docx"), "2024-03-12");
  assert.equal(day("March 12, 2024 Regular Meeting.pdf"), "2024-03-12");
  assert.equal(day("board-minutes-sept-2025.pdf"), "2025-09-01");
  assert.equal(day("12th March 2024 notes.txt"), "2024-03-12");
  assert.equal(day("FY2025 Budget.pdf"), "2025-07-01");
  // Several dates: the newest one wins ("amended" copies).
  assert.equal(day("Ordinance 2019-14 amended 2024-03-01.pdf"), "2024-03-01");
});

test("dateFromName ignores things that only look like dates", () => {
  assert.equal(dateFromName("Mayor's Report.pdf", NOW), null);
  assert.equal(dateFromName("parcel 13-45-6789.csv", NOW), null);
  // Feb 31 is not a date; only the year is usable.
  assert.equal(day("agenda 02-31-2024.pdf"), "2024-07-01");
  assert.equal(dateFromName("form 2099.pdf", NOW), null); // too far in the future
  // The website monitor's duplicate-name hash suffix is not a year.
  assert.equal(dateFromName("agenda (a2019b).pdf", NOW), null);
});

test("documentDate prefers explicit dates, then the file name, then publish/ingest time", () => {
  const base = { source: "notes.pdf", createdAt: "2026-01-01T00:00:00.000Z" };
  assert.equal(formatDate(documentDate(base, NOW)), "2026-01-01");
  assert.equal(
    formatDate(documentDate({ ...base, metadata: { publishedAt: "2025-05-05T00:00:00Z" } }, NOW)),
    "2025-05-05",
  );
  assert.equal(
    formatDate(
      documentDate(
        { ...base, source: "notes 2024-02-02.pdf", metadata: { publishedAt: "2025-05-05T00:00:00Z" } },
        NOW,
      ),
    ),
    "2024-02-02",
  );
  assert.equal(
    formatDate(
      documentDate(
        { ...base, source: "notes 2024-02-02.pdf", metadata: { documentDate: "2023-03-03T00:00:00Z" } },
        NOW,
      ),
    ),
    "2023-03-03",
  );
});

test("recencyFactor is bounded: today = 1, very old >= 1 - weight", () => {
  const settings = { weight: 0.3, halfLifeDays: 365 };
  assert.equal(recencyFactor(new Date(NOW), NOW, settings), 1);
  const oneYear = recencyFactor(new Date(NOW - 365 * 86400000), NOW, settings);
  assert.ok(Math.abs(oneYear - 0.85) < 1e-9);
  const ancient = recencyFactor(new Date(Date.UTC(1990, 0, 1)), NOW, settings);
  assert.ok(ancient >= 0.7 && ancient < 0.71);
  assert.equal(recencyFactor(new Date(NOW + 86400000 * 200), NOW, settings), 1); // FY budgets
  assert.equal(recencyFactor(null, NOW, settings), 1);
});

function rec(id, source, text, createdAt = "2026-11-01T00:00:00.000Z") {
  return { id, source, text, createdAt, metadata: null };
}

test("between equally relevant documents, the newer one ranks first", () => {
  const old = rec("old", "Fee Schedule 2019.pdf", "building permit fee schedule residential");
  const fresh = rec("new", "Fee Schedule 2026.pdf", "building permit fee schedule residential");
  // Old one is listed first in both rankings, so without the bias it would win.
  const ranked = fuseMatches(
    [{ record: old, score: 0.8 }, { record: fresh, score: 0.8 }],
    [{ record: old, score: 4 }, { record: fresh, score: 4 }],
    "building permit fee",
    5,
    NOW,
  );
  assert.deepEqual(ranked.map((m) => m.record.id), ["new", "old"]);
  assert.equal(formatDate(ranked[0].documentDate), "2026-07-01");
  assert.ok(ranked[1].relevanceScore > ranked[1].score, "old doc keeps its unbiased score");
});

test("a much more relevant older document still beats a weak recent one", () => {
  const strongOld = rec("old", "Zoning Code 2018.pdf", "setback requirements for residential zoning districts");
  const weakNew = rec("new", "Newsletter 2026-11-20.pdf", "holiday office hours");
  const ranked = fuseMatches(
    [{ record: strongOld, score: 0.9 }, { record: weakNew, score: 0.35 }],
    [{ record: strongOld, score: 5 }],
    "residential setback requirements",
    5,
    NOW,
  );
  assert.equal(ranked[0].record.id, "old");
});

test("the keyword-only fallback applies the same bias", () => {
  const old = rec("old", "Holiday Schedule 2020.pdf", "county offices closed");
  const fresh = rec("new", "Holiday Schedule 2026.pdf", "county offices closed");
  const ranked = fuseMatches(
    [],
    [{ record: old, score: 3 }, { record: fresh, score: 3 }],
    "county offices closed",
    5,
    NOW,
  );
  assert.deepEqual(ranked.map((m) => m.record.id), ["new", "old"]);
});

test("recency never lets an irrelevant recent document past the relevance gate", () => {
  const strongOld = rec("old", "Zoning Code 2018.pdf", "setback requirements for residential zoning districts");
  const weakNew = rec("new", "Newsletter 2026-11-20.pdf", "holiday office hours");
  const ranked = fuseMatches(
    [{ record: strongOld, score: 0.9 }, { record: weakNew, score: 0.35 }],
    [],
    "residential setback requirements",
    5,
    NOW,
  );
  assert.deepEqual(ranked.map((m) => m.record.id), ["old"]);
  assert.ok(ranked[0].relevanceScore >= ranked[0].score);
});

test("knownDocumentDate ignores the ingest time", () => {
  const undated = { source: "notes.pdf", createdAt: "2026-11-01T00:00:00.000Z" };
  assert.equal(knownDocumentDate(undated, NOW), null);
  assert.equal(formatDate(documentDate(undated, NOW)), "2026-11-01");
  assert.equal(
    formatDate(knownDocumentDate({ ...undated, metadata: { publishedAt: "2025-05-05T00:00:00Z" } }, NOW)),
    "2025-05-05",
  );
});

test("an undated document gets the average factor of the dated ones, not a brand-new boost", () => {
  const matches = [
    { record: rec("a", "Fee Schedule 2026.pdf", "x"), score: 1 },
    { record: rec("b", "Fee Schedule 2019.pdf", "x"), score: 1 },
    { record: rec("u", "Signed Agreement.pdf", "x"), score: 1 }, // ingested last month
  ];
  applyRecencyBias(matches, NOW);
  const [a, b, u] = matches;

  assert.ok(Math.abs(u.score - (a.score + b.score) / 2) < 1e-12);
  assert.ok(u.score < a.score && u.score > b.score);
  assert.equal(u.documentDate, null, "no fake date shown to the model or user");
});

test("with no dated documents in the set, recency changes nothing", () => {
  const matches = [
    { record: rec("u1", "Agreement.pdf", "x"), score: 0.5 },
    { record: rec("u2", "Form.pdf", "x"), score: 0.4 },
  ];
  applyRecencyBias(matches, NOW);
  assert.deepEqual(matches.map((m) => m.score), [0.5, 0.4]);
});

test("a slightly more relevant dated document beats an undated one ingested recently", () => {
  const fees = rec("fees", "FEE-SCHEDULE-2025.pdf", "recording fees deed");
  const agreement = rec("agr", "2600-154-A-Agreement_Signed.pdf", "agreement recording", "2026-11-20T00:00:00.000Z");
  const ranked = fuseMatches(
    [{ record: fees, score: 0.6 }, { record: agreement, score: 0.58 }],
    [],
    "How much does it cost to record a deed?",
    5,
    NOW,
  );
  assert.equal(ranked[0].record.id, "fees");
});
