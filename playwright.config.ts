import { tmpdir } from "node:os";
import { join } from "node:path";

import { defineConfig, devices } from "@playwright/test";

// Fail at config load so the server and test processes always share the same
// database, signing secret, allowlist and media directory.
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
  APP_ORIGIN: "http://127.0.0.1:3000",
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

// Workers inherit the runner's value, so they read the file its server writes.
process.env.E2E_SERVER_LOG ??= join(tmpdir(), `home-bar-e2e-server-${process.pid}.log`);
serverEnv.E2E_SERVER_LOG = process.env.E2E_SERVER_LOG;

export default defineConfig({
  testDir: "./tests",
  testMatch: "**/*.e2e.spec.ts",
  workers: 1,
  use: {
    baseURL: "http://127.0.0.1:3000",
    extraHTTPHeaders: { "x-forwarded-for": "127.0.0.1" },
  },
  projects: [
    {
      name: "mobile-360",
      use: {
        ...devices["Desktop Chrome"],
        viewport: { width: 360, height: 800 },
        isMobile: true,
        hasTouch: true,
      },
    },
    {
      name: "display-1080p",
      use: { ...devices["Desktop Chrome"], viewport: { width: 1920, height: 1080 } },
    },
  ],
  webServer: {
    command:
      "npm run db:migrate && npm run build && cp -r public .next/standalone/ && cp -r .next/static .next/standalone/.next/ && node .next/standalone/server.js 2>&1 | tee \"$E2E_SERVER_LOG\"",
    url: "http://127.0.0.1:3000/robots.txt",
    reuseExistingServer: false,
    timeout: 240_000,
    env: { ...serverEnv, HOSTNAME: "127.0.0.1", PORT: "3000" },
  },
});
