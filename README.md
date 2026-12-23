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

**Recency bias.** Among comparably relevant documents, newer ones rank higher (`backend/src/lib/recency.js`). A document's date is, in order of preference: the push API's `documentDate`, a date in the file name (`2024-03-12 Agenda.pdf`, `Minutes March 2024.pdf`, `FY2025 Budget.pdf`), or the county website's `Last-Modified` header. When it was added to CountyWyde is not used: a document with none of these dates is ranked neutrally, at the average recency of the dated matches it competes with, and is shown without a date. The bias is bounded, so a clearly better match from an older document still wins. The answer model is given each dated source's date and told to report the most recent information when sources disagree, and the search results show each source's date when it has one.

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

## Admin access

The admin page (`/admin`) is for signed-in administrator accounts only. There is no shared admin password in the page.

- **Adding and removing admins:** in the **Admins** section of `/admin`. Enter the person's email and your own password. If they already have an account (for example an approved county user), it becomes an admin and keeps its county. If not, the page offers to create an approved, admin-only account with no county and shows a one-time password once, for you to give them through some other channel than their email. Admins can remove other admins (which signs them out everywhere), but not themselves, and the last admin can't be removed. Every admin gets an email about each change.
- **The first admin** (any new database, e.g. a new deployment): nobody can open `/admin` yet, so create the first admin from the server with `npm run admin:set -- you@county.gov --create`. It prints a one-time password. Sign in with it, choose a new password, enter the emailed code, then open `/admin` to set up the authenticator app. After that, add everyone else from the page. The script also does the page's other jobs (`npm run admin:set -- someone@county.gov` grants admin, adding `false` removes it), for when nobody can sign in.
  - **On Railway,** run it inside the backend service: `railway ssh --service Backend --environment <env>`, then, in the app's folder, `node src/scripts/setAdmin.js you@county.gov --create`. `railway run` won't work: it runs the command on your own computer, which can't reach Railway's private database address. If `node` isn't found in the container, look for it with `ls /mise/shims/node /mise/installs/node/*/bin/node /nix/var/nix/profiles/default/bin/node`.
- **Authenticator app (required):** admin tools need a code from an authenticator app (TOTP: Google/Microsoft Authenticator, 1Password, Authy…), not an emailed code. A new admin signs in once with the emailed code, opens `/admin`, confirms their password and scans the QR code. From then on their sign-in asks for the app's code and no code is emailed, so a hacked mailbox alone can't get into admin tools. Each code works once. The app can't be changed from the web; after a lost phone, a server operator runs `npm run admin:reset-2fa -- someone@county.gov`, which signs them out and lets them set up a new one.
- **Signing in:** admin tools require a sign-in from the last `ADMIN_SESSION_MAX_AGE_MINUTES` (default 60); after that the page asks you to sign in again. Accounts still on a temporary password must change it first.
- **Requests:** admin changes are only accepted from the CountyWyde frontend's origin (`FRONTEND_ORIGIN`), on top of the `SameSite=Strict` session cookie.
- **Alerts:** every admin is emailed when someone becomes (or stops being) an admin, when an admin sets up or resets their authenticator app, and when an admin signs in from an IP address not seen for them before.
- **Activity log:** every admin change is recorded with who, when and from which IP, and shown at the bottom of the admin page. The `admin_audit_log` table is append-only: a database trigger refuses `UPDATE`, `DELETE` and `TRUNCATE`, so even a compromised admin account or app bug can't erase entries. (The database owner can still drop the trigger; copy the log somewhere separate if you need protection from that too.)
- **Break-glass key:** the old shared `ADMIN_KEY` is **off by default**. For server-side scripts only, set `ADMIN_KEY_ENABLED=true` with an `ADMIN_KEY` of at least 32 characters (e.g. `openssl rand -hex 32`). It is refused from browsers and every use is logged as `via: key`.

| Variable | Default | Purpose |
| --- | --- | --- |
| `TOTP_ENCRYPTION_KEY` | _unset_ | **Required.** 32 random bytes as hex (`openssl rand -hex 32`); encrypts authenticator-app secrets in the database. Keep it out of the database backups' reach; changing it means every admin must have their app reset. |
| `ADMIN_SESSION_MAX_AGE_MINUTES` | `60` | How recent an admin's sign-in must be to use admin tools. |
| `ADMIN_KEY_ENABLED` | `false` | Turn on the break-glass `X-Admin-Key` header for scripts. |
| `ADMIN_KEY` | _unset_ | The break-glass key (32+ characters). Ignored unless `ADMIN_KEY_ENABLED=true`. |
| `FRONTEND_ORIGIN` | _unset_ | Your public frontend URL, e.g. `https://countywyde.com`. Required in production for admin changes and search. |

### Client IP addresses (rate limits, blocks, audit log)

Every rate limit, IP block, audit-log entry and admin alert uses one helper, `backend/src/lib/clientIp.js`. Forwarding headers are only believed when you say a proxy is there:

| Variable | Default | Purpose |
| --- | --- | --- |
| `TRUST_PROXY` | `1` in production, `none` otherwise | `1`: one trusted proxy (Railway's edge) in front; use the last `X-Forwarded-For` entry. `none`: use the connection's address. |
| `CLOUDFLARE_PROXY` | `false` | `true` when traffic comes through Cloudflare: use `CF-Connecting-IP`, but only on requests whose upstream address is a Cloudflare edge address (built-in list) or in `CLOUDFLARE_TRUSTED_PROXIES`. |
| `CLOUDFLARE_TRUSTED_PROXIES` | _unset_ | Extra comma-separated CIDRs to treat as Cloudflare, e.g. the private address of a `cloudflared` tunnel service. |

### Optional: Cloudflare Access in front of admin tools

[Cloudflare Access](https://developers.cloudflare.com/cloudflare-one/policies/access/) (Cloudflare Zero Trust, free up to 50 users) adds a Cloudflare sign-in in front of the admin tools, so attackers can't even reach the CountyWyde admin login without first passing it. The backend checks Access's signed token itself, so requests that skip Cloudflare are refused.

1. Put the frontend and API domains on Cloudflare (proxied DNS, or a Cloudflare Tunnel with `cloudflared`).
2. In Zero Trust → Access → Applications, add a self-hosted application covering **both** `https://<frontend>/admin*` and `https://<api>/admin/*`. Add a policy that allows only your admins' emails (or your identity provider group). Under the application's CORS settings, turn on **Bypass options requests to origin** (the admin page calls the API from another origin).
3. Copy the application's **Application Audience (AUD) Tag**.
4. Set on the backend: `CF_ACCESS_TEAM_DOMAIN=<team>.cloudflareaccess.com`, `CF_ACCESS_AUD=<tag>`, and `CLOUDFLARE_PROXY=true` (plus `CLOUDFLARE_TRUSTED_PROXIES` if you use a tunnel). Optionally `CF_ACCESS_REQUIRE_MATCHING_EMAIL=true`, so the Access sign-in must be the same email as the CountyWyde admin account.
5. Close the side door: remove the backend's public Railway domain, or keep it and rely on step 4, which refuses `/admin/*` requests without a valid Access token. Scripts using the break-glass key then need an Access [service token](https://developers.cloudflare.com/cloudflare-one/identity/service-tokens/) too.

| Variable | Default | Purpose |
| --- | --- | --- |
| `CF_ACCESS_TEAM_DOMAIN` | _unset_ | Your Zero Trust team domain. Set together with `CF_ACCESS_AUD` to require Access on `/admin/*`. Setting only one refuses all admin requests (fails closed). |
| `CF_ACCESS_AUD` | _unset_ | The Access application's AUD tag (several, comma-separated, allowed). |
| `CF_ACCESS_REQUIRE_MATCHING_EMAIL` | `false` | Require the Access identity's email to match the admin account. |

## Public frontend URL

Use the public frontend URL, not the backend API endpoint.

Example:

```text
https://your-countywyde-site.com/
```

## Hosting the frontend and API on separate addresses

Sign-in uses `SameSite=Strict` cookies, so browsers only send them to the API when it's on the same site as the frontend. Two `*.up.railway.app` addresses are **different sites** (`up.railway.app` is a public suffix), so sign-in fails there with "2FA challenge is missing or expired". Pick one setup:

- **Your own domain (preferred):** put both on it, e.g. `app.example.com` and `api.example.com`, and point `NEXT_PUBLIC_API_URL` at the API.
- **No domain yet:** let the frontend forward `/api/*` to the backend (`frontend/proxy.ts`), so the browser only talks to the frontend.

| Service | Variable | Value |
| --- | --- | --- |
| Frontend | `BACKEND_URL` | The backend's address, e.g. `https://backend-xyz.up.railway.app`. Turns on the `/api` forwarding. |
| Frontend | `NEXT_PUBLIC_API_URL`, `NEXT_PUBLIC_API_BASE` | `/api` (used at build time: redeploy the frontend after changing them). |
| Both | `PROXY_SHARED_SECRET` | The same random value on both (`openssl rand -hex 32`, at least 32 characters). The frontend sends each visitor's IP with it, and the backend trusts that IP only when the secret matches. Without it, every visitor shares one rate limit. |
| Backend | `FRONTEND_ORIGIN` | Unchanged: the frontend's public URL. |

The backend stays reachable at its own address for the embed widget, the push API and scripts.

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
