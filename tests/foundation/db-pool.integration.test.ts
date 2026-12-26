// Pool guards (#36, #39, #43): the in-transaction timeout, the client error listener, guardedTransaction.
import { sql } from "drizzle-orm";
import type pg from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { checkDbReadiness, closeDb, getDb, guardedTransaction } from "@/db";
import { resetEnvForTest } from "@/env";
import { isTransientDbError } from "@/modules/access/access-service";
import { testDatabaseUrl } from "./helpers/pg-fixtures";

const pool = () => (getDb() as unknown as { $client: pg.Pool }).$client;

beforeAll(async () => {
  const values = {
    DATABASE_URL: testDatabaseUrl(),
    APP_ENV: "test",
    APP_ORIGIN: "http://127.0.0.1:3000",
    APP_SIGNING_SECRET: "a".repeat(64),
    GOOGLE_CLIENT_ID: "test-client",
    GOOGLE_CLIENT_SECRET: "test-secret",
    DB_STATEMENT_TIMEOUT_MS: "3000",
  };
  for (const [name, value] of Object.entries(values)) vi.stubEnv(name, value);
  resetEnvForTest();
  await closeDb();
});

afterAll(async () => {
  await closeDb();
  vi.unstubAllEnvs();
  resetEnvForTest();
});

describe("database pool", () => {
  it("sets idle_in_transaction_session_timeout on pooled connections", async () => {
    const { rows } = await getDb().execute(sql`SHOW idle_in_transaction_session_timeout`);
    expect(rows).toEqual([{ idle_in_transaction_session_timeout: "10s" }]);
  });

  it("enables TCP keepalive, so a silently dropped connection is detected (#141)", () => {
    expect(pool().options).toMatchObject({ keepAlive: true, keepAliveInitialDelayMillis: 10_000 });
  });

  it("passes the transaction config through", async () => {
    const rows = await guardedTransaction(
      async (tx) =>
        (
          await tx.execute(
            sql`SELECT current_setting('transaction_isolation') AS isolation, current_setting('transaction_read_only') AS read_only`,
          )
        ).rows,
      { isolationLevel: "repeatable read", accessMode: "read only" },
    );
    expect(rows).toEqual([{ isolation: "repeatable read", read_only: "on" }]);
  });

  it("releases the client when BEGIN fails", async () => {
    const before = pool().totalCount - pool().idleCount;
    for (let i = 0; i < 12; i++) {
      await expect(
        guardedTransaction(async () => 1, { isolationLevel: "nonsense" as "serializable" }),
      ).rejects.toThrow();
    }
    expect(pool().totalCount - pool().idleCount).toBe(before);
    expect(await guardedTransaction(async () => 1)).toBe(1);
  });

  it("logs only a safe code when a checked-out client errors, and discards it", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const client = await pool().connect();
      const failure = Object.assign(new Error("postgres://user:secret@host"), { code: "57P01" });
      expect(() => client.emit("error", failure)).not.toThrow();
      client.release(true);
      expect(error.mock.calls).toEqual([["[db] client connection error (57P01)"]]);
    } finally {
      error.mockRestore();
    }
  });

  it("survives the server dropping a connection inside a transaction", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await expect(
        guardedTransaction(async (tx) => {
          await tx.execute(sql`SET LOCAL idle_in_transaction_session_timeout = 50`);
          await new Promise((resolve) => setTimeout(resolve, 500));
          await tx.execute(sql`SELECT 1`);
        }),
      ).rejects.toThrow();
      expect(error.mock.calls.flat().join("\n")).toContain("(25P03)");
      expect(await guardedTransaction(async () => 1)).toBe(1);
    } finally {
      error.mockRestore();
    }
  });

  it.each(["resolves", "rejects"])(
    "frees the slot of a hung callback once the server ends the session, and survives one that late %s",
    async (ending) => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      const unhandled = vi.fn();
      process.on("unhandledRejection", unhandled);
      let finish!: () => void;
      const hung = new Promise<void>((resolve) => (finish = resolve));
      let lateQuery: Promise<unknown> | undefined;
      const before = pool().totalCount - pool().idleCount;
      try {
        const failure = await guardedTransaction(async (tx) => {
          await tx.execute(sql`SET LOCAL idle_in_transaction_session_timeout = 50`);
          await hung;
          lateQuery = tx.execute(sql`SELECT 1`);
          await lateQuery.catch(() => {});
          if (ending === "rejects") throw new Error("late failure");
        }).catch((error: unknown) => error);

        expect(isTransientDbError(failure)).toBe(true);
        expect((failure as { cause?: { code?: string } }).cause?.code).toBe("25P03");
        expect(pool().totalCount - pool().idleCount).toBe(before);

        finish();
        await vi.waitFor(() => expect(lateQuery).toBeDefined());
        await expect(lateQuery).rejects.toThrow();
        await new Promise((resolve) => setTimeout(resolve, 100));
        expect(unhandled).not.toHaveBeenCalled();
        expect(await guardedTransaction(async () => 1)).toBe(1);
        expect(pool().totalCount - pool().idleCount).toBe(before);
      } finally {
        finish();
        process.off("unhandledRejection", unhandled);
        vi.restoreAllMocks();
      }
    },
    5_000,
  );
});

describe("readiness probe coalescing (#4)", () => {
  type Deferred = { resolve: () => void; reject: (error: Error) => void };

  // Holds every query on the current pool until the test settles it.
  function holdQueries() {
    const held: Deferred[] = [];
    const query = vi.spyOn(pool(), "query").mockImplementation(
      () =>
        new Promise((resolve, reject) => {
          held.push({ resolve: () => resolve({ rows: [] } as never), reject });
        }) as never,
    );
    // The query is issued a few microtasks after the call.
    const issued = async (times: number) => {
      await new Promise((resolve) => setImmediate(resolve));
      expect(query).toHaveBeenCalledTimes(times);
    };
    return { held, issued };
  }

  const oks = (results: { ok: boolean }[]) => results.map((result) => result.ok);

  afterEach(async () => {
    vi.restoreAllMocks();
    await closeDb();
  });

  it("serves a burst from one query on one connection", async () => {
    await closeDb();
    const query = vi.spyOn(pool(), "query");
    const results = await Promise.all(Array.from({ length: 30 }, () => checkDbReadiness()));
    expect(oks(results)).toEqual(Array(30).fill(true));
    expect(query).toHaveBeenCalledTimes(1);
    expect(pool().totalCount).toBe(1);
  });

  it("starts a fresh probe once the last one settles, so transitions show at once", async () => {
    const { held, issued } = holdQueries();
    for (const [round, healthy] of [true, false, true].entries()) {
      const burst = Promise.all([checkDbReadiness(), checkDbReadiness(), checkDbReadiness()]);
      await issued(round + 1);
      if (healthy) held[round]!.resolve();
      else held[round]!.reject(new Error("down"));
      expect(oks(await burst)).toEqual(Array(3).fill(healthy));
    }
  });

  it("keeps each caller's timeout, and opens no second query while the first is still running", async () => {
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    try {
      const { held, issued } = holdQueries();
      const patient = checkDbReadiness(5_000);
      expect((await checkDbReadiness(20)).ok).toBe(false);
      expect((await checkDbReadiness(20)).ok).toBe(false);
      await issued(1);
      held[0]!.resolve();
      expect((await patient).ok).toBe(true);

      // Every caller has given up before the query fails.
      expect((await checkDbReadiness(20)).ok).toBe(false);
      await issued(2);
      held[1]!.reject(new Error("late failure"));
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off("unhandledRejection", unhandled);
    }
  });

  it("forgets an in-flight probe on closeDb(), and its late result leaves the next one alone", async () => {
    const old = holdQueries();
    const abandoned = checkDbReadiness();
    await old.issued(1);
    // pool.end() does not wait for the mocked query.
    await closeDb();

    const fresh = holdQueries();
    const current = checkDbReadiness();
    await fresh.issued(1);
    old.held[0]!.reject(new Error("closed"));
    expect((await abandoned).ok).toBe(false);

    const joined = checkDbReadiness();
    await fresh.issued(1);
    fresh.held[0]!.resolve();
    expect(oks(await Promise.all([current, joined]))).toEqual([true, true]);
  });
});
