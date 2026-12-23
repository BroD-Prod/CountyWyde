import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  experimental: {
    // proxy.ts forwards /api/* to the backend (see BACKEND_URL there), and
    // Next buffers each proxied request body up to this size. A larger body
    // would be cut off with only a logged warning, so this must exceed the
    // backend's biggest upload: 250 MB videos (uploadVideoControllers.js).
    proxyClientMaxBodySize: "350mb",
    // Forwarded API calls otherwise give up after 30 s; search answers and
    // video processing can take longer.
    proxyTimeout: 10 * 60 * 1000,
  },
};

export default nextConfig;
