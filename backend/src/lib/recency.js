// Recency bias for search ranking. County records go stale (budgets, fee
// schedules, meeting agendas get replaced every year), so when two chunks are
// about equally relevant the newer one should win. The bias is multiplicative
// and bounded: a brand-new document keeps its full relevance score and a very
// old one keeps at least (1 - SEARCH_RECENCY_WEIGHT) of it, so a clearly
// better match from an older document still outranks a weak recent one.

const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_FUTURE_MS = 2 * 365 * DAY_MS; // "FY2027 budget" is fine; "2099" is a typo
const MIN_YEAR = 1950;

const MONTHS = {
  jan: 1, january: 1, feb: 2, february: 2, mar: 3, march: 3, apr: 4, april: 4,
  may: 5, jun: 6, june: 6, jul: 7, july: 7, aug: 8, august: 8, sep: 9, sept: 9,
  september: 9, oct: 10, october: 10, nov: 11, november: 11, dec: 12, december: 12,
};
const MONTH_NAMES = Object.keys(MONTHS).sort((a, b) => b.length - a.length).join("|");

function recencySettings() {
  const weight = Number(process.env.SEARCH_RECENCY_WEIGHT);
  const halfLife = Number(process.env.SEARCH_RECENCY_HALF_LIFE_DAYS);
  return {
    weight: Number.isFinite(weight) ? Math.min(Math.max(weight, 0), 1) : 0.3,
    halfLifeDays: Number.isFinite(halfLife) && halfLife > 0 ? halfLife : 365,
  };
}

function validDate(year, month, day) {
  const y = Number(year);
  const m = Number(month);
  const d = Number(day);
  if (!Number.isInteger(y) || y < MIN_YEAR) return null;
  if (!(m >= 1 && m <= 12) || !(d >= 1 && d <= 31)) return null;
  const date = new Date(Date.UTC(y, m - 1, d));
  // Reject rollovers such as 02/31 -> March 3.
  if (date.getUTCMonth() !== m - 1 || date.getUTCDate() !== d) return null;
  return date;
}

/**
 * Pull the most recent plausible date out of a file name such as
 * "2024-03-12 Agenda.pdf", "minutes_03.12.2024.pdf", "March 12, 2024 notes"
 * or "FY2025 Budget.pdf". Returns null when the name carries no date.
 */
function dateFromName(name, now = Date.now()) {
  const text = String(name || "")
    .toLowerCase()
    // The website monitor disambiguates duplicate names as "agenda (3f9a20).pdf";
    // that hex hash is not a date.
    .replace(/\s\([0-9a-f]{6}\)(?=\.[a-z0-9]+$|$)/, "");
  if (!text) return null;
  const found = [];
  const add = (date) => {
    if (date && date.getTime() <= now + MAX_FUTURE_MS) found.push(date);
  };
  const each = (regex, fn) => {
    for (const match of text.matchAll(regex)) add(fn(match));
  };

  // 2024-03-12, 2024_3_12, 2024.03.12
  each(/(?<!\d)((?:19|20)\d{2})[-_. ](\d{1,2})[-_. ](\d{1,2})(?!\d)/g, (m) => validDate(m[1], m[2], m[3]));
  // 20240312
  each(/(?<!\d)((?:19|20)\d{2})(\d{2})(\d{2})(?!\d)/g, (m) => validDate(m[1], m[2], m[3]));
  // 03-12-2024, 3.12.2024, 03_12_2024 (US order)
  each(/(?<!\d)(\d{1,2})[-_. /](\d{1,2})[-_. /]((?:19|20)\d{2})(?!\d)/g, (m) => validDate(m[3], m[1], m[2]));
  // March 12, 2024 / mar 12 2024 / March 2024
  each(
    new RegExp(`(?<![a-z])(${MONTH_NAMES})\\.?[\\s_-]*(?:(\\d{1,2})(?:st|nd|rd|th)?,?[\\s_-]*)?((?:19|20)\\d{2})(?!\\d)`, "g"),
    (m) => validDate(m[3], MONTHS[m[1]], m[2] || 1),
  );
  // 12 March 2024
  each(
    new RegExp(`(?<!\\d)(\\d{1,2})(?:st|nd|rd|th)?[\\s_-]+(${MONTH_NAMES})\\.?[\\s_,-]*((?:19|20)\\d{2})(?!\\d)`, "g"),
    (m) => validDate(m[3], MONTHS[m[2]], m[1]),
  );

  if (found.length === 0) {
    // Fall back to a bare year ("FY2025", "2023 Annual Report"): use mid-year.
    each(/(?<!\d)((?:19|20)\d{2})(?!\d)/g, (m) => validDate(m[1], 7, 1));
  }

  if (found.length === 0) return null;
  return new Date(Math.max(...found.map((date) => date.getTime())));
}

function parseDate(value) {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

/**
 * When a chunk's document was current, from what the document itself says,
 * most trustworthy first:
 *   1. metadata.documentDate  - set explicitly by the county (push API)
 *   2. a date in the file name - usually the meeting/publication date
 *   3. metadata.publishedAt   - the county website's Last-Modified header
 * Returns null when none is known. The ingest time is deliberately not used:
 * it says when CountyWyde received the file, not how current it is, and
 * would make every undated file look brand new.
 */
function knownDocumentDate(record, now = Date.now()) {
  if (!record) return null;
  const metadata = record.metadata || {};
  return (
    parseDate(metadata.documentDate) ||
    dateFromName(record.originalFileName || record.source, now) ||
    dateFromName(metadata.name, now) ||
    parseDate(metadata.publishedAt)
  );
}

/** knownDocumentDate, falling back to createdAt (when CountyWyde ingested it). */
function documentDate(record, now = Date.now()) {
  if (!record) return null;
  return knownDocumentDate(record, now) || parseDate(record.createdAt);
}

/** Multiplier in [1 - weight, 1]: 1 for today, halving the penalty-free share every half-life. */
function recencyFactor(date, now = Date.now(), settings = recencySettings()) {
  if (!date || settings.weight === 0) return 1;
  const ageDays = Math.max(0, (now - date.getTime()) / DAY_MS);
  const freshness = 0.5 ** (ageDays / settings.halfLifeDays);
  return 1 - settings.weight + settings.weight * freshness;
}

/**
 * Scale each match's score by its document's recency. Keeps the unbiased
 * score as relevanceScore and records the date used (null when the document
 * has no known date) so it can be shown to the model and the user.
 *
 * A match with no known date gets the average factor of the dated matches
 * in the same set: neither boosted nor penalized against what it competes
 * with. (A factor of 1 would rank it as if published today.)
 */
function applyRecencyBias(matches, now = Date.now()) {
  const settings = recencySettings();
  const dated = matches.map((match) => knownDocumentDate(match.record, now));
  const datedFactors = dated
    .filter(Boolean)
    .map((date) => recencyFactor(date, now, settings));
  const neutralFactor =
    datedFactors.length > 0
      ? datedFactors.reduce((sum, factor) => sum + factor, 0) / datedFactors.length
      : 1;

  matches.forEach((match, index) => {
    const date = dated[index];
    match.relevanceScore = match.score;
    match.documentDate = date;
    match.score =
      match.score * (date ? recencyFactor(date, now, settings) : neutralFactor);
  });
  return matches;
}

function formatDate(date) {
  return date ? date.toISOString().slice(0, 10) : null;
}

module.exports = {
  dateFromName,
  knownDocumentDate,
  documentDate,
  recencyFactor,
  applyRecencyBias,
  formatDate,
  recencySettings,
};
