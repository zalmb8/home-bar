// RES-1: the pool-level transaction callers go through guardedTransaction, on an injected DbClient too.
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { guardedTransaction, type DbClient } from "@/db";
import * as schema from "@/db/schema";
import { getCatalogExportProjection } from "@/modules/catalog/projections";
import { createPortableBackupExportStream } from "@/modules/media/export-service";
import { drainMediaDeletionOutbox, enqueueMediaDeletions } from "@/modules/media/outbox";
import { createEphemeralDb, type EphemeralDb } from "./helpers/pg-fixtures";

let database: EphemeralDb;
let pool: pg.Pool;
let db: DbClient;
let failBegin = false;
let failedBegins = 0;

beforeAll(async () => {
  database = await createEphemeralDb("wave0_guarded");
  // One connection, so a single leaked client makes the next checkout time out.
  pool = new pg.Pool({ connectionString: database.url, max: 1, connectionTimeoutMillis: 1_000 });
  pool.on("connect", (client) => {
    const query = client.query;
    client.query = ((...args: unknown[]) => {
      const text = (args[0] as { text?: string }).text;
      if (failBegin && text?.startsWith("begin")) {
        failedBegins += 1;
        return Promise.reject(new Error("begin failed"));
      }
      return Reflect.apply(query, client, args) as unknown;
    }) as typeof client.query;
  });
  db = drizzle(pool, { schema });
  await migrate(db, { migrationsFolder: "./drizzle" });
}, 60_000);

beforeEach(() => {
  failBegin = false;
  failedBegins = 0;
});

afterAll(async () => {
  await pool.end();
  await database.drop();
});

const expectNoLeak = async () => {
  expect(pool.idleCount).toBe(pool.totalCount);
  failBegin = false;
  expect(await guardedTransaction(async () => 1, undefined, db)).toBe(1);
};

describe("guardedTransaction callers", () => {
  it("runs on the DbClient it is given", async () => {
    const rows = await guardedTransaction(
      async (tx) => (await tx.execute(sql`SELECT current_database() AS name`)).rows,
      undefined,
      db,
    );
    expect(rows).toEqual([{ name: database.name }]);
  });

  it("does not leak when BEGIN fails in the catalog export", async () => {
    failBegin = true;
    for (let i = 0; i < 3; i++) await expect(getCatalogExportProjection(db)).rejects.toThrow();
    expect(failedBegins).toBe(3);
    await expectNoLeak();
  });

  it("does not leak when BEGIN fails in the backup export", async () => {
    failBegin = true;
    const release = vi.fn();
    for (let i = 0; i < 3; i++) {
      await expect(createPortableBackupExportStream({ requestId: "req_test", release, db, blobStore: {} as never })).rejects.toThrow();
    }
    expect(failedBegins).toBe(3);
    await expectNoLeak();
  });

  it("does not leak when BEGIN fails in the avatar outbox drain", async () => {
    const key = `avatars/${randomUUID()}/0123456789abcdef.webp`;
    await db.transaction((tx) => enqueueMediaDeletions(tx, [key]));
    failBegin = true;
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const warnings = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      for (let i = 1; i <= 3; i++) {
        const now = new Date(Date.now() + i * 86_400_000);
        expect(await drainMediaDeletionOutbox({ db, now, blobStore: {} as never })).toMatchObject({ failed: 1 });
      }
    } finally {
      errors.mockRestore();
      warnings.mockRestore();
    }
    expect(failedBegins).toBe(3);
    await expectNoLeak();
  });
});
