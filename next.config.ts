import type { NextConfig } from "next";

// The photo upload path is left out of the middleware matcher, so the responses Next generates there
// itself take their headers from here. Next keeps these over a route handler's value of the same
// name, so nothing is sent twice. They do not reach the trailing-slash 308: Next 15.5 sends its
// redirects without `headers()` values, before any middleware, on every path.
// `headers()` is evaluated by `next build`: HSTS is in this list only if APP_ENV=production is set
// then. The upload route's own responses add HSTS at run time (`withMiddlewareDefaults`).
const PHOTO_UPLOAD_HEADERS = [
  { key: "X-Robots-Tag", value: "noindex, nofollow" },
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  { key: "X-Frame-Options", value: "DENY" },
  { key: "Content-Security-Policy", value: "frame-ancestors 'none'" },
];

const nextConfig: NextConfig = {
  output: "standalone",
  // Derivatives are generated and served through our own gated routes (ADR-003).
  images: { unoptimized: true },
  serverExternalPackages: ["sharp", "pg"],
  poweredByHeader: false,
  outputFileTracingRoot: import.meta.dirname,
  experimental: {
    // Next buffers a matched request's body before the middleware and its route run, so before any
    // authentication (10 MiB by default). Past this it truncates the body rather than refusing it,
    // so it must stay well above DEFAULT_MAX_JSON_BODY_BYTES, the largest body those routes accept.
    middlewareClientMaxBodySize: "512kb",
  },
  async headers() {
    const hsts = { key: "Strict-Transport-Security", value: "max-age=31536000; includeSubDomains" };
    return [
      {
        source: "/api/v1/cocktails/:cocktailId/photos",
        headers: process.env.APP_ENV === "production" ? [...PHOTO_UPLOAD_HEADERS, hsts] : PHOTO_UPLOAD_HEADERS,
      },
    ];
  },
};

export default nextConfig;
