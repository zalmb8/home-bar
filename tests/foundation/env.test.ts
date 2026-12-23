// VER-001 T2 and T3.
import { describe, expect, it } from "vitest";

import { EnvValidationError, parseEnv } from "@/env";

const SIGNING_SECRET = "a1".repeat(32);
const DB_PASSWORD = "db-password-sentinel-7f3a";
const CLIENT_SECRET = "google-secret-sentinel-19cc";
const S3_SECRET = "s3-secret-sentinel-55aa";

function env(overrides: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  return {
    APP_ENV: "test",
    APP_ORIGIN: "http://127.0.0.1:3000",
    DATABASE_URL: `postgresql://homebar:${DB_PASSWORD}@127.0.0.1:5433/homebar_test`,
    APP_SIGNING_SECRET: SIGNING_SECRET,
    GOOGLE_CLIENT_ID: "test-client",
    GOOGLE_CLIENT_SECRET: CLIENT_SECRET,
    ...overrides,
  } as unknown as NodeJS.ProcessEnv;
}

const production = {
  APP_ENV: "production",
  NODE_ENV: "production",
  APP_ORIGIN: "https://bar.example.test",
  TRUSTED_PROXY_IP_HEADER: "x-forwarded-for",
  MEDIA_STORE_MODE: "r2",
  S3_ENDPOINT: "https://account.r2.example.test",
  S3_BUCKET: "bucket",
  S3_ACCESS_KEY_ID: "key-id",
  S3_SECRET_ACCESS_KEY: S3_SECRET,
};

function failure(raw: NodeJS.ProcessEnv): EnvValidationError {
  try {
    parseEnv(raw);
  } catch (error) {
    expect(error).toBeInstanceOf(EnvValidationError);
    return error as EnvValidationError;
  }
  throw new Error("parseEnv() accepted an invalid environment");
}

describe("T2: fail-fast environment validation", () => {
  it("accepts the valid test and production baselines", () => {
    expect(parseEnv(env()).APP_SIGNING_SECRET_BYTES).toHaveLength(32);
    expect(parseEnv(env(production)).MEDIA_STORE_MODE).toBe("r2");
  });

  const cases: [string, Record<string, string | undefined>, string][] = [
    ["missing DATABASE_URL", { DATABASE_URL: undefined }, "DATABASE_URL"],
    ["missing APP_SIGNING_SECRET", { APP_SIGNING_SECRET: undefined }, "APP_SIGNING_SECRET"],
    ["short APP_SIGNING_SECRET", { APP_SIGNING_SECRET: "ab".repeat(31) }, "APP_SIGNING_SECRET"],
    ["odd-length hex APP_SIGNING_SECRET", { APP_SIGNING_SECRET: "a".repeat(65) }, "APP_SIGNING_SECRET"],
    ["production with http APP_ORIGIN", { ...production, APP_ORIGIN: "http://bar.example.test" }, "APP_ORIGIN"],
    ["r2 without S3_BUCKET", { ...production, S3_BUCKET: undefined }, "S3_BUCKET"],
    ["production without TRUSTED_PROXY_IP_HEADER", { ...production, TRUSTED_PROXY_IP_HEADER: undefined }, "TRUSTED_PROXY_IP_HEADER"],
    ["SKIP_STARTUP_CHECKS in production", { ...production, SKIP_STARTUP_CHECKS: "true" }, "SKIP_STARTUP_CHECKS"],
  ];

  it.each(cases)("rejects %s, naming only the invalid variable", (_label, overrides, variable) => {
    const raw = env(overrides);
    const { message } = failure(raw);
    const named = [...message.matchAll(/^ {2}- ([A-Z0-9_]+):/gm)].map((match) => match[1]);
    expect(named).toEqual([variable]);
    for (const secret of [DB_PASSWORD, CLIENT_SECRET, S3_SECRET, SIGNING_SECRET, raw.APP_SIGNING_SECRET, raw.DATABASE_URL]) {
      if (secret) expect(message).not.toContain(secret);
    }
  });

  it("never echoes rejected secret values", () => {
    const badSecret = "shortsecretsentinel";
    const badUrl = "mysql://user:url-password-sentinel@host/db";
    const { message } = failure(env({ APP_SIGNING_SECRET: badSecret, DATABASE_URL: badUrl }));
    expect(message).toContain("APP_SIGNING_SECRET");
    expect(message).toContain("DATABASE_URL");
    expect(message).not.toContain(badSecret);
    expect(message).not.toContain("url-password-sentinel");
  });
});

describe("T3: COHOST_ALLOWLIST", () => {
  it("fails closed to an empty set when unset", () => {
    const { COHOST_ALLOWLIST } = parseEnv(env({ COHOST_ALLOWLIST: undefined }));
    expect(COHOST_ALLOWLIST).toBeInstanceOf(Set);
    expect(COHOST_ALLOWLIST.size).toBe(0);
  });

  it("trims and lowercases a populated list", () => {
    const { COHOST_ALLOWLIST } = parseEnv(env({ COHOST_ALLOWLIST: " Alice@Example.com , bob@example.com " }));
    expect([...COHOST_ALLOWLIST]).toEqual(["alice@example.com", "bob@example.com"]);
  });

  it("rejects a malformed email without echoing the list", () => {
    const { message } = failure(env({ COHOST_ALLOWLIST: "alice@example.com,not-an-email" }));
    expect(message).toContain("COHOST_ALLOWLIST");
    expect(message).not.toContain("not-an-email");
    expect(message).not.toContain("alice@example.com");
  });
});
