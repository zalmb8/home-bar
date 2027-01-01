// VER-001: the headers src/proxy.ts puts on every matched response.
import { unstable_doesMiddlewareMatch } from "next/experimental/testing/server";
import { NextRequest } from "next/server";
import { afterEach, describe, expect, it, vi } from "vitest";

import { config, proxy } from "../../src/proxy";

const HSTS = "max-age=31536000; includeSubDomains";
const CSP =
  "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; " +
  "img-src 'self' blob:; font-src 'self'; connect-src 'self'; worker-src 'self'; manifest-src 'self'; " +
  "object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'";

function run(pathname = "/", headers: Record<string, string> = {}) {
  return proxy(new NextRequest(`http://127.0.0.1${pathname}`, { headers }));
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("proxy headers", () => {
  it("keeps crawlers out and forbids MIME sniffing", () => {
    const { headers } = run();
    expect(headers.get("x-robots-tag")).toBe("noindex, nofollow");
    expect(headers.get("x-content-type-options")).toBe("nosniff");
  });

  it("generates a new X-Request-Id, overwriting the client's, for the response and the route", () => {
    const first = run("/", { "x-request-id": "req_from_client" });
    const id = first.headers.get("x-request-id")!;
    expect(id).toMatch(/^req_[0-9a-f]{32}$/);
    // How Next carries an overridden request header on to the route.
    expect(first.headers.get("x-middleware-request-x-request-id")).toBe(id);
    expect(run().headers.get("x-request-id")).not.toBe(id);
  });

  it.each([
    ["/", "strict-origin-when-cross-origin"],
    ["/api/v1/cocktails", "strict-origin-when-cross-origin"],
    ["/enter/qr", "no-referrer"],
    ["/enter/invite", "no-referrer"],
    ["/enter/print", "no-referrer"],
    ["/auth/google/callback", "no-referrer"],
  ])("sets the Referrer-Policy for %s", (pathname, policy) => {
    expect(run(pathname).headers.get("referrer-policy")).toBe(policy);
  });

  it.each([
    "/",
    "/gate",
    "/promotion",
    "/admin/access",
    "/admin/tokens",
    "/api/v1/cocktails",
    "/enter/qr",
    "/enter/invite",
    "/enter/print",
    "/auth/google/callback",
    "/promotion-sw.js",
  ])("forbids framing and sends the Content-Security-Policy on %s", (pathname) => {
    const { headers } = run(pathname);
    expect(headers.get("x-frame-options")).toBe("DENY");
    expect(headers.get("content-security-policy")).toBe(CSP);
  });

  it("allows eval only under next dev", () => {
    vi.stubEnv("NODE_ENV", "development");
    expect(run().headers.get("content-security-policy")).toBe(
      CSP.replace("script-src 'self' 'unsafe-inline'", "script-src 'self' 'unsafe-inline' 'unsafe-eval'"),
    );
  });

  it("sends HSTS in production", () => {
    vi.stubEnv("APP_ENV", "production");
    expect(run().headers.get("strict-transport-security")).toBe(HSTS);
  });

  it.each(["development", "test"])("sends no HSTS in %s", (appEnv) => {
    vi.stubEnv("APP_ENV", appEnv);
    expect(run().headers.has("strict-transport-security")).toBe(false);
  });
});

describe("proxy matcher", () => {
  const matches = (url: string) => unstable_doesMiddlewareMatch({ config, url });

  it.each(["/api/v1/cocktails/abc/photos", "/api/v1/cocktails/abc/photos/"])("leaves out %s", (url) => {
    expect(matches(url)).toBe(false);
  });

  it.each([
    "/",
    "/gate",
    "/admin/access",
    "/admin/tokens",
    "/enter/qr",
    "/enter/invite",
    "/enter/print",
    "/auth/google/callback",
    "/api/v1/cocktails",
    "/api/v1/cocktails/abc",
    "/api/v1/cocktails/abc/photos/order",
    "/api/v1/cocktails/abc/photos/def",
    "/api/v1/ingredients",
  ])("matches %s", (url) => {
    expect(matches(url)).toBe(true);
  });
});
