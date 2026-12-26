// Issues #174 and #176: what CI needs to fail loudly and to explain a failure.
import { afterEach, describe, expect, it, vi } from "vitest";

async function loadConfig(ci: string) {
  vi.resetModules();
  vi.stubEnv("CI", ci);
  vi.stubEnv("TEST_DATABASE_URL", "postgresql://user:pass@127.0.0.1:5433/homebar_test");
  vi.stubEnv("APP_SIGNING_SECRET", "dummy");
  vi.stubEnv("COHOST_ALLOWLIST", "cohost@example.test");
  vi.stubEnv("E2E_BASE_URL", "");
  vi.stubEnv("E2E_PORT", "");
  vi.stubEnv("E2E_WORKERS", "");
  return (await import("../../playwright.config")).default;
}

describe("playwright.config.ts", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("on CI, refuses test.only and writes the HTML report", async () => {
    const config = await loadConfig("true");
    expect(config.forbidOnly).toBe(true);
    expect(config.reporter).toEqual([["dot"], ["html", { open: "never" }]]);
    expect(config.use?.trace).toBe("retain-on-failure");
    expect(config.captureGitInfo).toEqual({ commit: false, diff: false });
  });

  it("locally, allows test.only and lists results", async () => {
    const config = await loadConfig("");
    expect(config.forbidOnly).toBe(false);
    expect(config.reporter).toBe("list");
    expect(config.use?.trace).toBe("retain-on-failure");
  });
});
