// VER-001 T4, T5 and T13.
import { execFile } from "node:child_process";
import { promisify } from "node:util";

import { sql } from "drizzle-orm";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { GET } from "@/app/api/health/route";
import { closeDb, getDb } from "@/db";
import { resetEnvForTest } from "@/env";
import { resetLibheifProbeForTest, setLibheifProbeStateForTest } from "@/instrumentation";
import { createEphemeralDb, testDatabaseUrl, type EphemeralDb } from "./helpers/pg-fixtures";

async function useDatabase(url: string): Promise<void> {
  await closeDb();
  vi.stubEnv("DATABASE_URL", url);
  resetEnvForTest();
}

beforeAll(() => {
  vi.stubEnv("APP_ENV", "test");
  vi.stubEnv("APP_ORIGIN", "http://127.0.0.1:3000");
  vi.stubEnv("APP_SIGNING_SECRET", "0".repeat(63) + "1");
  vi.stubEnv("GOOGLE_CLIENT_ID", "test-client");
  vi.stubEnv("GOOGLE_CLIENT_SECRET", "test-secret");
  vi.stubEnv("COHOST_ALLOWLIST", "cohost@example.com");
  vi.stubEnv("MEDIA_STORE_MODE", "local");
  vi.stubEnv("TRUSTED_PROXY_IP_HEADER", "x-forwarded-for");
  vi.stubEnv("DB_STATEMENT_TIMEOUT_MS", undefined);
});

afterAll(async () => {
  await closeDb();
  resetLibheifProbeForTest();
  resetEnvForTest();
  vi.unstubAllEnvs();
});

describe("T4: statement timeout", () => {
  it("cancels pg_sleep(5) with 57014 within 3.5s and keeps the pool healthy", async () => {
    await useDatabase(testDatabaseUrl());
    const db = getDb();
    await db.execute(sql`SELECT 1`);
    const startedAt = performance.now();
    const error = await db.execute(sql`SELECT pg_sleep(5)`).then(
      () => null,
      (reason: unknown) => reason as { code?: string; cause?: { code?: string } },
    );
    const elapsed = performance.now() - startedAt;
    expect(error?.cause?.code ?? error?.code).toBe("57014");
    expect(elapsed).toBeGreaterThanOrEqual(2_900);
    expect(elapsed).toBeLessThanOrEqual(3_500);
    const result = await db.execute(sql`SELECT 1 AS one`);
    expect(result.rows).toEqual([{ one: 1 }]);
  });
});

describe("T5: GET /api/health", () => {
  // The host's prebuilt sharp cannot decode HEIC; VER-001 steps 4b and 4d prove the real probe.
  const request = () => new Request("http://127.0.0.1:3000/api/health");

  function expectHealthHeaders(response: Response): void {
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("x-robots-tag")).toBe("noindex, nofollow");
    expect(response.headers.get("x-request-id")).toMatch(/^req_[0-9a-f]{32}$/);
  }

  it("returns 200 with a healthy database", async () => {
    await useDatabase(testDatabaseUrl());
    setLibheifProbeStateForTest("ok");
    const response = await GET(request());
    expect(response.status).toBe(200);
    expectHealthHeaders(response);
    expect(await response.json()).toEqual({
      status: "ok",
      checks: { postgres: "ok", libheif: "ok" },
      serverTime: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/),
    });
  });

  it("answers a concurrent burst from one database query (#4)", async () => {
    await useDatabase(testDatabaseUrl());
    setLibheifProbeStateForTest("ok");
    const pool = (getDb() as unknown as { $client: pg.Pool }).$client;
    const query = vi.spyOn(pool, "query");
    try {
      const responses = await Promise.all(Array.from({ length: 30 }, () => GET(request())));
      expect(responses.map((response) => response.status)).toEqual(Array(30).fill(200));
      expect(query).toHaveBeenCalledTimes(1);
      expect(pool.totalCount).toBe(1);
    } finally {
      query.mockRestore();
    }
  });

  it("returns a sanitized 503 when the database is unreachable", async () => {
    await useDatabase("postgresql://homebar:health-password-sentinel@127.0.0.1:1/health_db_sentinel");
    setLibheifProbeStateForTest("ok");
    const response = await GET(request());
    expect(response.status).toBe(503);
    expectHealthHeaders(response);
    const text = await response.text();
    expect(JSON.parse(text)).toEqual({
      status: "degraded",
      checks: { postgres: "unavailable", libheif: "ok" },
      serverTime: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/),
    });
    for (const fragment of ["sentinel", "postgresql://", "127.0.0.1", "ECONNREFUSED", "    at "]) {
      expect(text).not.toContain(fragment);
    }
  });
});

describe("T13: media_deletion_outbox migration", () => {
  let database: EphemeralDb;
  let client: pg.Client;

  beforeAll(async () => {
    database = await createEphemeralDb("ver001_outbox");
    await promisify(execFile)("npm", ["run", "db:migrate"], {
      env: { ...process.env, DATABASE_URL: database.url },
      timeout: 45_000,
    });
    client = new pg.Client({ connectionString: database.url });
    await client.connect();
  }, 60_000);

  afterAll(async () => {
    await client?.end();
    await database?.drop();
  });

  const insert = "INSERT INTO media_deletion_outbox (id, object_key, attempts) VALUES (gen_random_uuid(), $1, $2)";

  it("creates the table and the retry index", async () => {
    const table = await client.query("SELECT to_regclass('public.media_deletion_outbox') IS NOT NULL AS found");
    expect(table.rows[0].found).toBe(true);
    const index = await client.query(
      "SELECT indexdef FROM pg_indexes WHERE indexname = 'idx_media_deletion_outbox_next_retry_at'",
    );
    expect(index.rows).toHaveLength(1);
    expect(index.rows[0].indexdef).toContain("(next_retry_at, created_at)");
  });

  it("enforces a unique object_key", async () => {
    await client.query(insert, ["cocktails/dup.webp", 0]);
    await expect(client.query(insert, ["cocktails/dup.webp", 0])).rejects.toMatchObject({ code: "23505" });
    const ignored = await client.query(`${insert} ON CONFLICT (object_key) DO NOTHING`, ["cocktails/dup.webp", 0]);
    expect(ignored.rowCount).toBe(0);
    const count = await client.query("SELECT count(*)::int AS n FROM media_deletion_outbox");
    expect(count.rows[0].n).toBe(1);
  });

  it("rejects negative attempts", async () => {
    await expect(client.query(insert, ["cocktails/negative.webp", -1])).rejects.toMatchObject({
      code: "23514",
      constraint: "media_deletion_outbox_attempts_check",
    });
  });
});
