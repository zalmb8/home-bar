// Issue #161: nothing may migrate or reset a database whose name does not end in _test.
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { assertTestDatabaseUrl } from "../../scripts/test-database-url.mjs";
import { testDatabaseUrl } from "./helpers/pg-fixtures";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const SERVER_URL = "postgresql://user:pass@127.0.0.1:5433";
const SAFE = `${SERVER_URL}/homebar_test`;
const UNSAFE = `${SERVER_URL}/homebar_prod`;
const REFUSED = /must name a disposable database ending in _test/;

describe("assertTestDatabaseUrl", () => {
  it.each([SAFE, `${SAFE}?sslmode=disable`, "postgres://user:pass@db.example/homebar_e2e_w0_ab12_test"])(
    "returns %s unchanged",
    (url) => {
      expect(assertTestDatabaseUrl(url, "TEST_DATABASE_URL")).toBe(url);
    },
  );

  it.each([
    ["unset", undefined],
    ["empty", ""],
    ["malformed", "not a url"],
    ["a bare name", "homebar_test"],
    ["another database", UNSAFE],
    ["no database", SERVER_URL],
    ["_test only in the query", `${UNSAFE}?application_name=x_test`],
    ["_test only in the fragment", `${UNSAFE}#_test`],
    ["_test in the middle", `${SERVER_URL}/homebar_test_copy`],
    ["a trailing slash", `${SAFE}/`],
    // node-postgres takes the database from ?db= here, whatever the path says.
    ["a socket URL", "socket:/var/run/pg_test?db=homebar_prod"],
    ["a path with no leading slash", "postgresql:_test"],
    ["a name cut short by %00", `${UNSAFE}%00application_name%00x_test`],
  ])("refuses %s", (_case, url) => {
    expect(() => assertTestDatabaseUrl(url, "TEST_DATABASE_URL")).toThrow(REFUSED);
  });

  it("names the variable but never repeats the password", () => {
    const run = () => assertTestDatabaseUrl(UNSAFE, "DATABASE_URL");
    expect(run).toThrow(/DATABASE_URL/);
    expect(run).not.toThrow(/pass@/);
  });
});

describe("testDatabaseUrl", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("accepts a _test database and refuses any other", () => {
    vi.stubEnv("TEST_DATABASE_URL", SAFE);
    expect(testDatabaseUrl()).toBe(SAFE);
    vi.stubEnv("TEST_DATABASE_URL", UNSAFE);
    expect(() => testDatabaseUrl()).toThrow(REFUSED);
  });
});

describe("disposableDatabaseUrl", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("applies the same guard to TEST_DATABASE_URL", async () => {
    const { disposableDatabaseUrl } = await import("../support/sessions");
    vi.stubEnv("TEST_DATABASE_URL", SAFE);
    expect(disposableDatabaseUrl()).toBe(SAFE);
    // A path ending in _test is not enough: node-postgres would connect to ?db= here.
    vi.stubEnv("TEST_DATABASE_URL", "socket:/var/run/pg_test?db=homebar_prod");
    expect(() => disposableDatabaseUrl()).toThrow(REFUSED);
  });
});

describe("playwright.config.ts", () => {
  it("refuses an unsafe TEST_DATABASE_URL at import time", async () => {
    vi.resetModules();
    vi.stubEnv("TEST_DATABASE_URL", UNSAFE);
    vi.stubEnv("APP_SIGNING_SECRET", "dummy");
    vi.stubEnv("COHOST_ALLOWLIST", "cohost@example.test");
    vi.stubEnv("E2E_BASE_URL", "");
    try {
      await expect(import("../../playwright.config")).rejects.toThrow(REFUSED);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

// Longer than the child's own 20s timeout, so that a slow runner reports that one.
describe("scripts/e2e-webserver.mjs", { timeout: 30_000 }, () => {
  let bin: string;
  let calls: string;

  // A stand-in npm, first on PATH: it records what it was asked to run and which database it was
  // given, then fails, so the script never reaches a real migration, build or server.
  beforeEach(() => {
    bin = mkdtempSync(join(tmpdir(), "home-bar-fake-npm-"));
    calls = join(bin, "calls");
    writeFileSync(join(bin, "npm"), `#!/bin/sh\necho "$* $DATABASE_URL" >> "${calls}"\nexit 1\n`);
    chmodSync(join(bin, "npm"), 0o755);
  });
  afterEach(() => {
    rmSync(bin, { recursive: true, force: true });
  });

  function start(urls: { DATABASE_URL?: string; TEST_DATABASE_URL?: string }) {
    const env: NodeJS.ProcessEnv = { ...process.env, PATH: `${bin}${delimiter}${process.env.PATH}` };
    delete env.DATABASE_URL;
    delete env.TEST_DATABASE_URL;
    delete env.E2E_SERVER_LOG;
    return spawnSync(process.execPath, ["scripts/e2e-webserver.mjs"], {
      cwd: ROOT,
      env: { ...env, ...urls },
      encoding: "utf8",
      timeout: 20_000,
    });
  }

  it.each([
    ["DATABASE_URL is not a test database", { DATABASE_URL: UNSAFE }],
    ["DATABASE_URL is not, though TEST_DATABASE_URL is", { DATABASE_URL: UNSAFE, TEST_DATABASE_URL: SAFE }],
    ["only a non-test TEST_DATABASE_URL is set", { TEST_DATABASE_URL: UNSAFE }],
    // drizzle-kit would otherwise take DATABASE_URL from a .env file.
    ["neither is set", {}],
  ])("exits non-zero before db:migrate when %s", (_case, urls) => {
    const result = start(urls);
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(REFUSED);
    expect(existsSync(calls)).toBe(false);
  });

  it.each([
    ["DATABASE_URL", { DATABASE_URL: SAFE }],
    ["TEST_DATABASE_URL alone", { TEST_DATABASE_URL: SAFE }],
  ])("migrates the database named by %s", (_case, urls) => {
    start(urls);
    expect(readFileSync(calls, "utf8")).toBe(`run db:migrate ${SAFE}\n`);
  });
});
