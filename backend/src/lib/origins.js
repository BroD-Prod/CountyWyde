// Browser origins allowed to call the API with credentials: the CountyWyde
// frontend (FRONTEND_ORIGIN in production) plus the local dev server.
const configuredFrontendOrigin = String(
  process.env.FRONTEND_ORIGIN || process.env.ALLOWED_ORIGIN || "",
).trim();

const allowedOrigins = new Set(
  ["http://localhost:3000", "http://127.0.0.1:3000", configuredFrontendOrigin].filter(Boolean),
);

function isAllowedOrigin(req) {
  const origin = String(req.headers.origin || "").trim();
  return Boolean(origin) && allowedOrigins.has(origin);
}

module.exports = { allowedOrigins, isAllowedOrigin };
