import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";

// Two jobs, both before any page renders:
//
// 1. Same-origin API. With BACKEND_URL set, requests to /api/* are forwarded
//    to the backend, so the browser talks to one site. Hosted on two
//    *.up.railway.app addresses, the frontend and backend are different
//    "sites" to the browser (up.railway.app is a public suffix), and the
//    backend's SameSite=Strict session and sign-in cookies would never be
//    sent back. Through /api they're first-party cookies of the frontend.
//    The visitor's IP goes along in X-CountyWyde-Client-IP, which the backend
//    believes only alongside the shared PROXY_SHARED_SECRET.
//
// 2. Framing policy (below).
//
// The list of origins allowed to embed the search widget in an <iframe> is
// sourced from the backend's embed_origins table (the same table the
// /admin/embed-origins API manages) via a public, read-only endpoint. This
// keeps a single allowlist instead of an env var and the DB table drifting
// out of sync — onboarding or revoking a partner via the admin API takes
// effect here too, no redeploy required. The list is cached briefly so
// most requests don't pay for a backend round trip.
// Server-side calls need an absolute address: NEXT_PUBLIC_API_URL may be the
// relative "/api" that browsers use when the API is proxied.
const BACKEND_URL = (process.env.BACKEND_URL || "").replace(/\/+$/, "");
const API_URL = BACKEND_URL || process.env.NEXT_PUBLIC_API_URL || "http://localhost:1337";
const PROXY_SHARED_SECRET = process.env.PROXY_SHARED_SECRET || "";
const API_PREFIX = "/api";
const CLIENT_IP_HEADER = "x-countywyde-client-ip";
const PROXY_SECRET_HEADER = "x-countywyde-proxy-secret";
const EMBED_ORIGINS_CACHE_TTL_MS = 60 * 1000;
const EMBED_ORIGINS_FETCH_TIMEOUT_MS = 3000;

let cachedEmbedOrigins: string[] = [];
let cachedAt = 0;

async function getAllowedEmbedOrigins(): Promise<string[]> {
    const now = Date.now();
    if (now - cachedAt < EMBED_ORIGINS_CACHE_TTL_MS) {
        return cachedEmbedOrigins;
    }

    try {
        const response = await fetch(`${API_URL}/embed-origins/allowed`, {
            signal: AbortSignal.timeout(EMBED_ORIGINS_FETCH_TIMEOUT_MS),
        });
        if (!response.ok) {
            throw new Error(`Unexpected status ${response.status}`);
        }
        const data = await response.json();
        cachedEmbedOrigins = Array.isArray(data.origins) ? data.origins : [];
        cachedAt = now;
    } catch {
        // Keep serving the last known-good list on a transient failure so a
        // backend blip doesn't lock out every embed partner at once. If
        // we've never successfully fetched, fail closed ([] => 'self' only)
        // rather than open.
        if (cachedAt === 0) {
            cachedEmbedOrigins = [];
        }
    }

    return cachedEmbedOrigins;
}

// The visitor's address as Railway's edge reported it: the edge appends the
// address it received the connection from as the last X-Forwarded-For entry
// (earlier entries are whatever the client sent).
function clientIp(request: NextRequest): string {
    const hops = (request.headers.get("x-forwarded-for") || "")
        .split(",")
        .map((hop) => hop.trim())
        .filter(Boolean);
    return hops.at(-1) || request.headers.get("x-real-ip") || "";
}

function proxyToBackend(request: NextRequest): NextResponse {
    const { pathname, search } = request.nextUrl;
    const target = new URL(`${BACKEND_URL}${pathname.slice(API_PREFIX.length) || "/"}${search}`);

    const headers = new Headers(request.headers);
    // Never pass through a client's own copy of these.
    headers.delete(CLIENT_IP_HEADER);
    headers.delete(PROXY_SECRET_HEADER);
    const ip = clientIp(request);
    if (PROXY_SHARED_SECRET && ip) {
        headers.set(CLIENT_IP_HEADER, ip);
        headers.set(PROXY_SECRET_HEADER, PROXY_SHARED_SECRET);
    }

    return NextResponse.rewrite(target, { request: { headers } });
}

export async function proxy(request: NextRequest) {
    const { pathname } = request.nextUrl;
    if (BACKEND_URL && (pathname === API_PREFIX || pathname.startsWith(`${API_PREFIX}/`))) {
        return proxyToBackend(request);
    }

    const response = NextResponse.next();
    const isEmbeddableRoute = request.nextUrl.pathname === "/";

    if (isEmbeddableRoute) {
        const allowedEmbedOrigins = await getAllowedEmbedOrigins();
        const frameAncestors =
            allowedEmbedOrigins.length > 0
                ? `'self' ${allowedEmbedOrigins.join(" ")}`
                : "'self'";
        response.headers.set(
            "Content-Security-Policy",
            `frame-ancestors ${frameAncestors};`,
        );
    } else {
        // Non-search pages (admin, account, upload, etc.) should never be framed.
        response.headers.set("Content-Security-Policy", "frame-ancestors 'none';");
        response.headers.set("X-Frame-Options", "DENY");
    }

    return response;
}

export const config = {
    matcher: ["/((?!_next/static|_next/image|favicon.ico).*)"],
};
