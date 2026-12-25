// #83: HSTS on the photo upload path, which the built-server test cannot run in production.
import { afterEach, describe, expect, it, vi } from "vitest";

import nextConfig from "../../next.config";
import * as route from "@/app/api/v1/cocktails/[cocktailId]/photos/route";

const HSTS = "max-age=31536000; includeSubDomains";
const URL = "http://127.0.0.1/api/v1/cocktails/abc/photos";

afterEach(() => {
  vi.unstubAllEnvs();
});

describe.each([
  ["production", HSTS],
  ["test", undefined],
])("photo upload path HSTS with APP_ENV=%s", (appEnv, expected) => {
  it.each(["GET", "PUT", "PATCH", "DELETE", "OPTIONS"] as const)("answers %s with the run-time value", async (method) => {
    vi.stubEnv("APP_ENV", appEnv);
    const response = await route[method](new Request(URL, { method }));
    expect(response.headers.get("strict-transport-security") ?? undefined).toBe(expected);
    expect(response.headers.get("x-frame-options")).toBe("DENY");
    expect(response.headers.get("content-security-policy")).toBe("frame-ancestors 'none'");
  });

  it("is in the next.config.ts list to match the build's value", async () => {
    vi.stubEnv("APP_ENV", appEnv);
    const [rule] = await nextConfig.headers!();
    expect(rule!.headers.find((header) => header.key === "Strict-Transport-Security")?.value).toBe(expected);
  });
});
