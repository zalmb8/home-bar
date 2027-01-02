import { defineConfig, devices } from "@playwright/test";

import { assertTestDatabaseUrl } from "./scripts/test-database-url.mjs";
import { EXTERNAL_SERVER, ORIGIN } from "./tests/support/server";
import { required } from "./tests/support/server-env";

// Fail at config load so the server and test processes always share the same
// database, signing secret and allowlist. A server started separately (E2E_BASE_URL)
// has to be given the same values, and the same media directory, by whoever starts it.
for (const name of ["TEST_DATABASE_URL", "APP_SIGNING_SECRET", "COHOST_ALLOWLIST"]) required(name);
// Before anything migrates or resets it, including with a server started separately.
assertTestDatabaseUrl(process.env.TEST_DATABASE_URL, "TEST_DATABASE_URL");
if (EXTERNAL_SERVER) required("LOCAL_MEDIA_DIR");

/** A server started separately is shared, so only one worker may use it. */
function workerCount(): number {
  if (EXTERNAL_SERVER) return 1;
  const value = process.env.E2E_WORKERS;
  if (!value) return process.env.CI ? 2 : 3;
  if (!/^[1-9]\d*$/.test(value)) {
    throw new Error(`E2E_WORKERS must be a positive whole number, not "${value}"`);
  }
  return Number(value);
}

// Specs that skip themselves at one viewport, so that project need not load them. A spec in neither
// list runs in both mobile-360 and display-1080p.
const MOBILE_ONLY = [
  "**/access-ui.e2e.spec.ts",
  "**/admin-promotion-ui.e2e.spec.ts",
  "**/catalog-ui.e2e.spec.ts",
  "**/export-ui.e2e.spec.ts",
  "**/host-nav-ui.e2e.spec.ts",
  "**/host-feature-ui.e2e.spec.ts",
  "**/reviews-ui.e2e.spec.ts",
];
// The soaks take about a minute or more, so they have a project of their own, outside the default run.
const SOAK_ONLY = "**/display-soak.e2e.spec.ts";
const DISPLAY_ONLY = ["**/display-client.e2e.spec.ts", "**/display-preload-skip.e2e.spec.ts", SOAK_ONLY];

export default defineConfig({
  testDir: "./tests",
  testMatch: "**/*.e2e.spec.ts",
  workers: workerCount(),
  // Builds and migrates once; each worker then starts its own server (tests/support/e2e-test.ts).
  globalSetup: "./tests/support/e2e-global-setup.ts",
  globalTeardown: "./tests/support/e2e-global-teardown.ts",
  // A committed test.only would otherwise leave CI green having run only that test.
  forbidOnly: Boolean(process.env.CI),
  // On failure, ci.yml uploads the report written here and test-results/.
  reporter: process.env.CI ? [["dot"], ["html", { open: "never" }]] : "list",
  // The report goes into a public artifact: keep commit authors' emails and diffs out of it.
  captureGitInfo: { commit: false, diff: false },
  use: {
    baseURL: ORIGIN,
    trace: "retain-on-failure",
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
});
