import { NextResponse, type NextRequest } from "next/server";

// The photo upload path is left out: Next buffers every matched request's body and truncates it at
// `middlewareClientMaxBodySize` before the route runs. That path gets these headers from
// next.config.ts and its route handlers instead.
export const config = { matcher: ["/((?!api/v1/cocktails/[^/]+/photos/?$).*)"] };

// Static rather than nonce-based: Next's inline hydration scripts and the /promotion HTML that the
// service worker replays offline need 'unsafe-inline'. `blob:` is for the slideshow's ObjectURLs,
// on every page because a client-side navigation keeps the first document's policy. Only
// `next dev` needs 'unsafe-eval'.
function contentSecurityPolicy(): string {
  const devEval = process.env.NODE_ENV === "development" ? " 'unsafe-eval'" : "";
  return [
    "default-src 'self'",
    `script-src 'self' 'unsafe-inline'${devEval}`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' blob:",
    "font-src 'self'",
    "connect-src 'self'",
    "worker-src 'self'",
    "manifest-src 'self'",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join("; ");
}

export function middleware(request: NextRequest) {
  // Always server-generated: a client-supplied X-Request-Id is overwritten.
  const requestId = `req_${crypto.randomUUID().replaceAll("-", "")}`;
  const requestHeaders = new Headers(request.headers);
  requestHeaders.set("x-request-id", requestId);

  const response = NextResponse.next({ request: { headers: requestHeaders } });
  const { pathname } = request.nextUrl;
  const carriesEntrySecret = pathname.startsWith("/enter/") || pathname.startsWith("/auth/google/");

  response.headers.set("X-Request-Id", requestId);
  response.headers.set("X-Robots-Tag", "noindex, nofollow");
  response.headers.set("X-Content-Type-Options", "nosniff");
  // No page is meant to be framed (clickjacking). X-Frame-Options covers browsers without CSP 2.
  response.headers.set("X-Frame-Options", "DENY");
  response.headers.set("Content-Security-Policy", contentSecurityPolicy());
  response.headers.set(
    "Referrer-Policy",
    carriesEntrySecret ? "no-referrer" : "strict-origin-when-cross-origin",
  );
  if (process.env.APP_ENV === "production") {
    response.headers.set("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
  }
  return response;
}
