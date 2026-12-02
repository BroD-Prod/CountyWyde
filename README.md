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

## Admin access

The admin page (`/admin`) is for signed-in administrator accounts only. There is no shared admin password in the page.

- **Becoming an admin:** an account is made an admin from the server, with the account's email:
  `npm run admin:set -- someone@county.gov` (add `false` to remove admin rights, which also signs them out everywhere). On Railway: `railway run --service backend npm run admin:set -- someone@county.gov`.
- **Signing in:** admins sign in like everyone else (password + emailed code). Admin tools require a sign-in from the last `ADMIN_SESSION_MAX_AGE_MINUTES` (default 240); after that the page asks you to sign in again. Accounts still on a temporary password must change it first.
- **Requests:** admin changes are only accepted from the CountyWyde frontend's origin (`FRONTEND_ORIGIN`), on top of the `SameSite=Strict` session cookie.
- **Activity log:** every admin change (approvals, county moves, security resets, embed sites, admin grants) is recorded with who, when and from which IP, and shown at the bottom of the admin page.
- **Break-glass key:** the old shared `ADMIN_KEY` is **off by default**. For server-side scripts only, set `ADMIN_KEY_ENABLED=true` with an `ADMIN_KEY` of at least 32 characters (e.g. `openssl rand -hex 32`). It is refused from browsers and every use is logged as `via: key`.

| Variable | Default | Purpose |
| --- | --- | --- |
| `ADMIN_SESSION_MAX_AGE_MINUTES` | `240` | How recent an admin's sign-in must be to use admin tools. |
| `ADMIN_KEY_ENABLED` | `false` | Turn on the break-glass `X-Admin-Key` header for scripts. |
| `ADMIN_KEY` | _unset_ | The break-glass key (32+ characters). Ignored unless `ADMIN_KEY_ENABLED=true`. |
| `FRONTEND_ORIGIN` | _unset_ | Your public frontend URL, e.g. `https://countywyde.com`. Required in production for admin changes and search. |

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
