# CountyWyde

CountyWyde is a county records search application with a public frontend and a backend API. The frontend can be embedded into a county website with an iframe so the county can offer a search widget without exposing the full CountyWyde application.

## API documentation

The backend OpenAPI specification is maintained in [backend/openapi.yaml](backend/openapi.yaml). It documents the authenticated account flows, upload endpoints, video processing routes, and public search contract used by the application.

## Document integrations

Signed-in, approved county accounts can keep their documents in sync from **Account → Integrations**:

- **Monitor your website (no code):** register a page that lists documents, an RSS feed, a sitemap, or a direct file link. The backend checks it every 6 hours, daily, or weekly (`backend/src/lib/sourceCrawler.js`), ingests new PDF/DOCX/CSV/TXT/JSON files, and re-indexes files whose content changed. At most 25 new files are ingested per check, so large back-catalogs load over several runs.
- **Developer API:** create a county API key and call `POST/GET/DELETE /api/v1/documents` with `Authorization: Bearer <key>`. Keys are stored hashed, scoped to the creator's county, and stop working if revoked or if the creator's account leaves that county.

Environment variables:

| Variable | Default | Purpose |
| --- | --- | --- |
| `DOCUMENT_MONITOR_ENABLED` | `true` | Set to `false` to stop the scheduled website checks on this instance. |
| `INTEGRATIONS_ALLOW_PRIVATE_URLS` | `false` | Dev/test only (ignored in production): lets monitored URLs point at localhost. |

The push API also accepts an optional `documentDate` (e.g. `"2026-11-04"`) so search knows how current a document is.

## Search freshness and caching

**Recency bias.** Among comparably relevant documents, newer ones rank higher (`backend/src/lib/recency.js`). A document's date is, in order of preference: the push API's `documentDate`, a date in the file name (`2024-03-12 Agenda.pdf`, `Minutes March 2024.pdf`, `FY2025 Budget.pdf`), the county website's `Last-Modified` header, or when it was added. The bias is bounded, so a clearly better match from an older document still wins. The answer model is given each source's date and told to report the most recent information when sources disagree, and the search results show each source's date.

**Popular-query cache.** With `REDIS_URL` set, answers to each county's popular questions are cached in Redis (`backend/src/lib/searchCache.js`). Popularity is counted per county + state, and a question is cached only after it has been asked `SEARCH_CACHE_MIN_HITS` times in that county within the past one to two weeks. Any upload, delete, push-API call or website-monitor update for a county invalidates that county's cached answers immediately. Queries are stored only as hashes. If Redis is unset, down or slow, search works normally without the cache. The `X-Cache: HIT|MISS` response header shows which path served a request.

For local development: `docker run -d --name countywyde-redis -p 6379:6379 redis:7-alpine`, then set `REDIS_URL=redis://127.0.0.1:6379` in `backend/.env`.

| Variable | Default | Purpose |
| --- | --- | --- |
| `SEARCH_RECENCY_WEIGHT` | `0.3` | 0–1. The most an old document's score can be reduced by its age (0 turns the bias off). |
| `SEARCH_RECENCY_HALF_LIFE_DAYS` | `365` | How quickly that reduction grows with age. |
| `REDIS_URL` | _unset_ | Redis connection string. Unset = no cache. |
| `SEARCH_CACHE_ENABLED` | `true` | Set to `false` to turn the cache off without removing `REDIS_URL`. |
| `SEARCH_CACHE_MIN_HITS` | `3` | How many times a county must ask a question before its answer is cached. |
| `SEARCH_CACHE_TTL_SECONDS` | `21600` | How long a cached answer lives (6 h) if the county's documents don't change. |

## Public frontend URL

Use the public frontend URL, not the backend API endpoint.

Example:

```text
https://your-countywyde-site.com/
```

## Iframe embed pattern

A county website can embed the search UI by setting the `embed` query parameter and passing the county/state values.

```html
<iframe
  src="https://your-countywyde-site.com/?embed=1&state=TX&county=Travis"
  width="100%"
  height="700"
  title="CountyWyde search"
  loading="lazy"
></iframe>
```

### Supported query params

- `embed=1` — enables embedded mode
- `state=<state abbreviation>` — sets the state value
- `county=<county name>` — sets the county value

Example with a different county:

```html
<iframe
  src="https://your-countywyde-site.com/?embed=1&state=CA&county=Los Angeles"
  width="100%"
  height="700"
  title="CountyWyde search"
></iframe>
```

## Notes

- The iframe should point to the frontend application URL, not the backend `/search` API route.
- The frontend page reads `embed`, `state`, and `county` from the query string and pre-populates them.
- This keeps the embed flow compatible with county websites while preserving the CountyWyde search logic in one place.
- If the county wants a cleaner embedded widget, they can hide the surrounding navigation/header in the embedded variation or use a styled wrapper around the iframe.

## Example implementation

```html
<div class="countywyde-widget">
  <iframe
    src="https://your-countywyde-site.com/?embed=1&state=TX&county=Travis"
    width="100%"
    height="720"
    title="CountyWyde Search"
    style="border: 0; width: 100%; min-height: 720px;"
  ></iframe>
</div>
```

## Current frontend behavior

The homepage currently checks for `embed=1` and uses the existing search params flow to initialize the county/state selection. The logic is implemented in the frontend home page and expects the embed widget to be launched with the appropriate query string values.
