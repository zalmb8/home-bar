// The environment of a server Playwright starts, and of the build made for it. Never imported by src/.
import { ORIGIN } from "./server";

export function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`playwright.config.ts: ${name} must be set`);
  return value;
}

export function serverEnv(databaseUrl: string): Record<string, string> {
  const env: Record<string, string> = {
    DATABASE_URL: databaseUrl,
    APP_SIGNING_SECRET: required("APP_SIGNING_SECRET"),
    COHOST_ALLOWLIST: required("COHOST_ALLOWLIST"),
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
    if (value !== undefined) env[name] = value;
  }
  return env;
}
