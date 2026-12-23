const { createServer, get } = require("node:http");
require("dotenv").config();
const security = require("./src/lib/security");
const {
  getSearch,
  postSearch,
} = require("./src/controllers/searchControllers");
const {
  uploadFile,
  getUpload,
  getOriginalDocument,
  getOriginalDocumentBySource,
  deleteUpload,
} = require("./src/controllers/uploadFilesControllers");
const {
  login,
  verifyTwoFactor,
  resendTwoFactor,
  requestAccountAccess,
  createAccount,
  deleteAccount,
  getAccount,
  getSession,
  getCounties,
  getStates,
  updateAccount,
  adminUpdateAccountCounty,
  adminSearchAccounts,
  logout,
  getAdminAuditLog,
  changePassword,
  requestPasswordReset,
  resetPasswordWithToken,
  getPendingAccounts,
  approveAccount,
  rejectAccount,
  getPendingAccountRequests,
  approveAccountRequest,
  rejectAccountRequest,
  getSecurityOverview,
  clearSecurityState,
} = require("./src/controllers/accountControllers");

const {
  uploadVideoFile,
  getVideoStatus,
  getVideoTranscript,
  getVideoFile,
} = require("./src/controllers/uploadVideoControllers");

const {
  getAllowedEmbedOrigins,
  getEmbedOrigins,
  createEmbedOrigin,
  revokeEmbedOrigin,
} = require("./src/controllers/embedOriginsControllers");

const {
  getIntegrations,
  createApiKey,
  revokeApiKey,
  createSource,
  updateSource,
  deleteSource,
  checkSourceNow,
  getSourceDocuments,
} = require("./src/controllers/integrationsControllers");

const {
  pushDocument,
  listDocuments,
  deleteDocument,
} = require("./src/controllers/publicApiControllers");

const { setupTotp, confirmTotp } = require("./src/controllers/adminTotpControllers");
const { listAdmins, grantAdmin, revokeAdmin } = require("./src/controllers/adminManagementControllers");

const { startDocumentMonitor } = require("./src/lib/sourceCrawler");
const searchCache = require("./src/lib/searchCache");

const hostname = process.env.HOSTNAME || "127.0.0.1";
const port = Number(process.env.PORT || 1337);
const { allowedOrigins, isAllowedOrigin } = require("./src/lib/origins");
// --- AI Search Rate Limiter ---
const searchRateWindow = new Map();
const SEARCH_RATE_LIMIT = 5; // Max 5 searches
const SEARCH_WINDOW_MS = 60 * 1000; // Per 60 seconds (1 minute)

// Which address a request came from: see src/lib/clientIp.js (TRUST_PROXY,
// CLOUDFLARE_PROXY). Shared with the other rate limits and the audit log.
const { getClientIp } = require("./src/lib/clientIp");

function checkSearchRateLimit(req, res) {
  const now = Date.now();
  const ip = getClientIp(req);
  const state = searchRateWindow.get(ip);

  // If new IP or the window has expired, reset their count
  if (!state || state.resetAt <= now) {
    searchRateWindow.set(ip, { count: 1, resetAt: now + SEARCH_WINDOW_MS });
    return false; // Allowed
  }

  state.count += 1;
  if (state.count > SEARCH_RATE_LIMIT) {
    res.statusCode = 429;
    res.setHeader("Content-Type", "application/json");
    res.setHeader("Retry-After", Math.ceil((state.resetAt - now) / 1000));
    res.end(
      JSON.stringify({
        error: "Too many search requests. Please wait a minute and try again.",
      }),
    );
    return true; // Blocked
  }

  return false; // Allowed
}

// searchRateWindow only overwrites an IP's entry on its next request, so an
// IP that never comes back would otherwise sit in the map forever. Sweep
// expired entries periodically instead of letting it grow unbounded.
const SEARCH_RATE_CLEANUP_INTERVAL_MS = 5 * 60 * 1000;
setInterval(() => {
  const now = Date.now();
  for (const [ip, state] of searchRateWindow) {
    if (state.resetAt <= now) {
      searchRateWindow.delete(ip);
    }
  }
}, SEARCH_RATE_CLEANUP_INTERVAL_MS).unref();

const server = createServer(async (req, res) => {
  const requestContext = security.beginRequest(req);
  const originalEnd = res.end;
  res.end = function patchedEnd(...args) {
    if (!res.__securityLogged) {
      res.__securityLogged = true;
      // Bookkeeping after the response: an error here must never become an
      // unhandled rejection, which would stop the whole server.
      security.completeRequest(req, res, requestContext).catch((error) => {
        console.error("[security] request bookkeeping failed:", error?.message);
      });
    }
    return originalEnd.apply(this, args);
  };

  res.setHeader("Content-Type", "application/json");
  const requestOrigin = String(req.headers.origin || "").trim();
  const resolvedOrigin = allowedOrigins.has(requestOrigin)
    ? requestOrigin
    : "http://localhost:3000";
  res.setHeader("Access-Control-Allow-Origin", resolvedOrigin);
  res.setHeader("Vary", "Origin");
  res.setHeader("Access-Control-Allow-Credentials", "true");
  res.setHeader(
    "Access-Control-Allow-Methods",
    "GET, POST, PATCH, DELETE, OPTIONS",
  );
  res.setHeader(
    "Access-Control-Allow-Headers",
    "Content-Type, X-Admin-Key, X-File-Name, X-Upload-Filename, X-Video-Created-At, X-Embed-Referrer",
  );
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("Cache-Control", "no-store");
  // Baseline hardening for a JSON-only API; routes that stream files override this.
  res.setHeader("Content-Security-Policy", "default-src 'none'; frame-ancestors 'none'");
  res.setHeader("Permissions-Policy", "geolocation=(), camera=(), microphone=()");
  res.setHeader("Cross-Origin-Resource-Policy", "same-site");
  if (process.env.NODE_ENV === "production") {
    res.setHeader(
      "Strict-Transport-Security",
      "max-age=63072000; includeSubDomains",
    );
  }

  if (req.method === "OPTIONS") {
    res.statusCode = 200;
    res.end();
    return;
  }

  // These checks run outside the route try/catch below, so a database error
  // in them would otherwise be an unhandled rejection (server exit). If the
  // checks themselves fail, serve the request rather than go down.
  let blockInfo = null;
  let rateLimit = { allowed: true };
  try {
    blockInfo = await security.isBlocked(req);
    if (!blockInfo) rateLimit = await security.checkRateLimit(req);
  } catch (error) {
    console.error("[security] block/rate-limit check failed:", error?.message);
  }
  if (blockInfo) {
    res.statusCode = 403;
    res.setHeader(
      "Retry-After",
      Math.ceil((blockInfo.blockedUntil - Date.now()) / 1000),
    );
    res.end(
      JSON.stringify({ error: "Request blocked due to suspicious activity" }),
    );
    return;
  }

  if (!rateLimit.allowed) {
    res.statusCode = rateLimit.statusCode || 429;
    if (rateLimit.retryAfterSeconds) {
      res.setHeader("Retry-After", rateLimit.retryAfterSeconds);
    }
    res.end(JSON.stringify({ error: rateLimit.error || "Too many requests" }));
    return;
  }

  const path = req.url.split("?")[0];

  try {
    if (path === "/search" && req.method === "GET") {
      await getSearch(req, res);
      return;
    }

    if (path === "/search" && req.method === "POST") {
      // /search is only ever called by a browser (the main site or an
      // embedded widget), both of which always send an Origin header, so a
      // request without one is rejected rather than let through.
      if (!isAllowedOrigin(req)) {
        res.statusCode = 403;
        res.end(JSON.stringify({ error: "Origin not allowed" }));
        return;
      }
      if (checkSearchRateLimit(req, res)) {
        return;
      }
      await postSearch(req, res);
      return;
    }

    if (path === "/upload" && req.method === "POST") {
      await uploadFile(req, res);
      return;
    }

    if (path === "/upload" && req.method === "GET") {
      await getUpload(req, res);
      return;
    }

    if (path === "/upload" && req.method === "DELETE") {
      await deleteUpload(req, res);
      return;
    }

    if (path === "/upload/video" && req.method === "POST") {
      await uploadVideoFile(req, res);
      return;
    }

    const videoStatusMatch = path.match(/^\/upload\/video\/([^/]+)\/status$/);
    if (videoStatusMatch && req.method === "GET") {
      await getVideoStatus(req, res, decodeURIComponent(videoStatusMatch[1]));
      return;
    }

    const videoTranscriptMatch = path.match(
      /^\/upload\/video\/([^/]+)\/transcript$/,
    );
    if (videoTranscriptMatch && req.method === "GET") {
      await getVideoTranscript(req, res, decodeURIComponent(videoTranscriptMatch[1]));
      return;
    }

    const videoFileMatch = path.match(/^\/upload\/video\/([^/]+)\/original$/);
    if (videoFileMatch && req.method === "GET") {
      getVideoFile(req, res, decodeURIComponent(videoFileMatch[1]));
      return;
    }

    if (req.method === "GET") {
      const documentMatch = path.match(/^\/documents\/([^/]+)\/original$/);
      if (documentMatch) {
        await getOriginalDocument(req, res, decodeURIComponent(documentMatch[1]));
        return;
      }

      if (path === "/documents/") {
        await getOriginalDocumentBySource(req, res);
        return;
      }
    }

    if (path === "/account/signup" && req.method === "POST") {
      await createAccount(req, res);
      return;
    }

    if (path === "/account/request-access" && req.method === "POST") {
      await requestAccountAccess(req, res);
      return;
    }

    if (path === "/account/delete" && req.method === "DELETE") {
      await deleteAccount(req, res);
      return;
    }

    if (path === "/account/login" && req.method === "POST") {
      await login(req, res);
      return;
    }

    if (path === "/account/2fa/verify" && req.method === "POST") {
      await verifyTwoFactor(req, res);
      return;
    }

    if (path === "/account/2fa/resend" && req.method === "POST") {
      await resendTwoFactor(req, res);
      return;
    }

    if (path === "/account/logout" && req.method === "POST") {
      await logout(req, res);
      return;
    }

    if (path === "/admin/totp/setup" && req.method === "POST") {
      await setupTotp(req, res);
      return;
    }

    if (path === "/admin/totp/confirm" && req.method === "POST") {
      await confirmTotp(req, res);
      return;
    }

    if (path === "/admin/audit-log" && req.method === "GET") {
      await getAdminAuditLog(req, res);
      return;
    }

    if (path === "/account/session" && req.method === "GET") {
      await getSession(req, res);
      return;
    }

    if (path === "/counties" && req.method === "GET") {
      await getCounties(req, res);
      return;
    }

    if (path === "/states" && req.method === "GET") {
      await getStates(req, res);
      return;
    }

    if (path === "/account/update" && req.method === "PATCH") {
      await updateAccount(req, res);
      return;
    }

    if (path === "/account/password" && req.method === "PATCH") {
      await changePassword(req, res);
      return;
    }

    if (path === "/account/password/forgot" && req.method === "POST") {
      await requestPasswordReset(req, res);
      return;
    }

    if (path === "/account/password/reset" && req.method === "POST") {
      await resetPasswordWithToken(req, res);
      return;
    }

    if (path === "/account" && req.method === "GET") {
      await getAccount(req, res);
      return;
    }

    if (path === "/admin/pending" && req.method === "GET") {
      await getPendingAccounts(req, res);
      return;
    }

    if (path === "/admin/account-requests" && req.method === "GET") {
      await getPendingAccountRequests(req, res);
      return;
    }

    if (path === "/admin/account-requests/approve" && req.method === "PATCH") {
      await approveAccountRequest(req, res);
      return;
    }

    if (path === "/admin/account-requests/reject" && req.method === "DELETE") {
      await rejectAccountRequest(req, res);
      return;
    }

    if (path === "/admin/approve" && req.method === "PATCH") {
      await approveAccount(req, res);
      return;
    }

    if (path === "/admin/reject" && req.method === "DELETE") {
      await rejectAccount(req, res);
      return;
    }

    if (path === "/admin/accounts" && req.method === "GET") {
      await adminSearchAccounts(req, res);
      return;
    }

    if (path === "/admin/accounts/county" && req.method === "PATCH") {
      await adminUpdateAccountCounty(req, res);
      return;
    }

    if (path === "/admin/admins" && req.method === "GET") {
      await listAdmins(req, res);
      return;
    }

    if (path === "/admin/admins" && req.method === "POST") {
      await grantAdmin(req, res);
      return;
    }

    if (path === "/admin/admins" && req.method === "DELETE") {
      await revokeAdmin(req, res);
      return;
    }

    if (path === "/admin/security" && req.method === "GET") {
      await getSecurityOverview(req, res);
      return;
    }

    if (path === "/admin/security" && req.method === "DELETE") {
      await clearSecurityState(req, res);
      return;
    }

    if (path === "/embed-origins/allowed" && req.method === "GET") {
      await getAllowedEmbedOrigins(req, res);
      return;
    }

    if (path === "/admin/embed-origins" && req.method === "GET") {
      await getEmbedOrigins(req, res);
      return;
    }

    if (path === "/admin/embed-origins" && req.method === "POST") {
      await createEmbedOrigin(req, res);
      return;
    }

    if (path === "/admin/embed-origins/revoke" && req.method === "PATCH") {
      await revokeEmbedOrigin(req, res);
      return;
    }

    // --- Document integrations (account page; signed-in county users only) ---
    if (path === "/account/integrations" && req.method === "GET") {
      await getIntegrations(req, res);
      return;
    }

    if (path === "/account/integrations/api-keys" && req.method === "POST") {
      await createApiKey(req, res);
      return;
    }

    const apiKeyMatch = path.match(/^\/account\/integrations\/api-keys\/([^/]+)$/);
    if (apiKeyMatch && req.method === "DELETE") {
      await revokeApiKey(req, res, decodeURIComponent(apiKeyMatch[1]));
      return;
    }

    if (path === "/account/integrations/sources" && req.method === "POST") {
      await createSource(req, res);
      return;
    }

    const sourceMatch = path.match(/^\/account\/integrations\/sources\/([^/]+)$/);
    if (sourceMatch && req.method === "PATCH") {
      await updateSource(req, res, decodeURIComponent(sourceMatch[1]));
      return;
    }
    if (sourceMatch && req.method === "DELETE") {
      await deleteSource(req, res, decodeURIComponent(sourceMatch[1]));
      return;
    }

    const sourceCheckMatch = path.match(/^\/account\/integrations\/sources\/([^/]+)\/check$/);
    if (sourceCheckMatch && req.method === "POST") {
      await checkSourceNow(req, res, decodeURIComponent(sourceCheckMatch[1]));
      return;
    }

    const sourceDocsMatch = path.match(/^\/account\/integrations\/sources\/([^/]+)\/documents$/);
    if (sourceDocsMatch && req.method === "GET") {
      await getSourceDocuments(req, res, decodeURIComponent(sourceDocsMatch[1]));
      return;
    }

    // --- County push API (API-key auth, server-to-server) ---
    if (path === "/api/v1/documents" && req.method === "POST") {
      await pushDocument(req, res);
      return;
    }

    if (path === "/api/v1/documents" && req.method === "GET") {
      await listDocuments(req, res);
      return;
    }

    if (path === "/api/v1/documents" && req.method === "DELETE") {
      await deleteDocument(req, res);
      return;
    }

    res.statusCode = 404;
    res.end(JSON.stringify({ error: "Not Found" }));
  } catch {
    res.statusCode = 500;
    res.end(JSON.stringify({ error: "Internal Server Error" }));
  }
});

server.listen(port, hostname, () => {
  console.log(`Server running at http://${hostname}:${port}/`);
  startDocumentMonitor();
  if (process.env.REDIS_URL) {
    searchCache.ready().then((ok) =>
      console.log(ok ? "[searchCache] Redis connected; popular searches will be cached per county" : "[searchCache] Redis not reachable yet; searching without cache"),
    );
  } else {
    console.log("[searchCache] REDIS_URL not set; search cache disabled");
  }
});
