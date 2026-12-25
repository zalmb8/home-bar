import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { defineConfig, devices } from "@playwright/test";

import { EXTERNAL_SERVER, LOCAL_PORT, ORIGIN } from "./tests/support/server";

// Fail at config load so the server and test processes always share the same
// database, signing secret, allowlist and media directory. A server started
// separately (E2E_BASE_URL) has to be given the same values by whoever starts it.
function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`playwright.config.ts: ${name} must be set`);
  return value;
}

const serverEnv: Record<string, string> = {
  DATABASE_URL: required("TEST_DATABASE_URL"),
  APP_SIGNING_SECRET: required("APP_SIGNING_SECRET"),
  COHOST_ALLOWLIST: required("COHOST_ALLOWLIST"),
  LOCAL_MEDIA_DIR: required("LOCAL_MEDIA_DIR"),
  APP_ENV: "test",
  APP_ORIGIN: ORIGIN,
  GOOGLE_CLIENT_ID: "test-client",
  GOOGLE_CLIENT_SECRET: "test-secret",
  MEDIA_STORE_MODE: "local",
  TRUSTED_PROXY_IP_HEADER: "x-forwarded-for",
  // Developer machines may lack the HEIC decoder; the container probes cover it.
  SKIP_STARTUP_CHECKS: "true",
};

for (const name of ["COHOST_SESSION_GENERATION", "API_TOKEN_GENERATION"]) {
  const value = process.env[name];
  if (value !== undefined) serverEnv[name] = value;
}

// The log of the server under test, which the leak scan reads. For a server Playwright starts, a
// temporary file is made and removed when the run ends; a path you set yourself is kept. A server
// started separately has no log here unless you name the file its output goes to.
if (!EXTERNAL_SERVER && !process.env.E2E_SERVER_LOG) {
  const log = join(tmpdir(), `home-bar-e2e-server-${process.pid}.log`);
  // Workers inherit this value, so they read the file and never register the removal.
  process.env.E2E_SERVER_LOG = log;
  // Unlike globalTeardown, this also runs when the server fails to start.
  process.on("exit", () => rmSync(log, { force: true }));
}
if (process.env.E2E_SERVER_LOG) serverEnv.E2E_SERVER_LOG = process.env.E2E_SERVER_LOG;

// Specs that skip themselves at one viewport, so that project need not load them. A spec in neither
// list runs in both mobile-360 and display-1080p.
const MOBILE_ONLY = [
  "**/access-ui.e2e.spec.ts",
  "**/admin-promotion-ui.e2e.spec.ts",
  "**/catalog-ui.e2e.spec.ts",
  "**/export-ui.e2e.spec.ts",
  "**/reviews-ui.e2e.spec.ts",
];
// The soaks take about a minute or more, so they have a project of their own, outside the default run.
const SOAK_ONLY = "**/display-soak.e2e.spec.ts";
const DISPLAY_ONLY = ["**/display-client.e2e.spec.ts", "**/display-preload-skip.e2e.spec.ts", SOAK_ONLY];

export default defineConfig({
  testDir: "./tests",
  testMatch: "**/*.e2e.spec.ts",
  workers: 1,
  use: {
    baseURL: ORIGIN,
    extraHTTPHeaders: { "x-forwarded-for": "127.0.0.1" },
  },
  projects: [
    {
      name: "mobile-360",
      testIgnore: DISPLAY_ONLY,
      use: {
        ...devices["Desktop Chrome"],
        viewport: { width: 360, height: 800 },
        isMobile: true,
        hasTouch: true,
      },
    },
    {
      name: "display-1080p",
      testIgnore: [...MOBILE_ONLY, SOAK_ONLY],
      use: { ...devices["Desktop Chrome"], viewport: { width: 1920, height: 1080 } },
    },
    {
      name: "display-soak",
      testMatch: SOAK_ONLY,
      use: { ...devices["Desktop Chrome"], viewport: { width: 1920, height: 1080 } },
    },
  ],
  webServer: EXTERNAL_SERVER
    ? undefined
    : {
        // Migrates, builds when the build is out of date, then serves and writes E2E_SERVER_LOG.
        command: "node scripts/e2e-webserver.mjs",
        url: `${ORIGIN}/robots.txt`,
        reuseExistingServer: false,
        timeout: 240_000,
        env: { ...serverEnv, HOSTNAME: "127.0.0.1", PORT: LOCAL_PORT },
      },
});
