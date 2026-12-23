import { sql } from "drizzle-orm";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import pg from "pg";

import { getEnv } from "@/env";
import * as schema from "./schema";

export type DbClient = NodePgDatabase<typeof schema>;
export type DbTransaction = Parameters<Parameters<DbClient["transaction"]>[0]>[0];
export type DbExecutor = DbClient | DbTransaction;

type Connection = { pool: pg.Pool; db: DbClient };

// On globalThis in every environment: Next bundles instrumentation and route handlers separately,
// and closeDb() must drain the pool the routes use. It also survives HMR reloads in development.
const globalCache = globalThis as typeof globalThis & { __homeBarDb?: Connection };

function connect(): Connection {
  const env = getEnv();
  const pool = new pg.Pool({
    connectionString: env.DATABASE_URL,
    max: 10,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 3_000,
    statement_timeout: env.DB_STATEMENT_TIMEOUT_MS,
    // The client timer starts before the server's. The margin lets PostgreSQL cancel first, so
    // callers get SQLSTATE 57014; this remains the backstop for a server that stops answering.
    query_timeout: env.DB_STATEMENT_TIMEOUT_MS + 250,
    // Bounds a transaction whose callback hangs between statements, which neither timer above sees.
    // The floor clears the longest legitimate in-transaction wait (the 5s locked avatar delete).
    idle_in_transaction_session_timeout: Math.max(env.DB_STATEMENT_TIMEOUT_MS * 3, 10_000),
  });
  // pg-pool listens only while a client is idle. Without this, a connection that drops while
  // checked out (the timeout above does that) is an unhandled 'error' event.
  pool.on("connect", (client) => {
    client.on("error", (error: Error & { code?: string }) => {
      const code = [error.code, error.name].find((value) => value && /^[0-9A-Z_]{2,32}$/.test(value));
      console.error(`[db] client connection error (${code ?? "unknown"})`);
    });
  });
  // Without a listener, a dropped idle connection crashes the process. The client listener below
  // has already logged it.
  pool.on("error", () => {});
  // query_timeout rejects a query without closing its socket, so a failed rollback can release a
  // client that is still busy or inside a transaction. Ending it here makes pg-pool remove it.
  pool.on("release", (error, client) => {
    const state = client as pg.PoolClient & {
      readyForQuery: boolean;
      getTransactionStatus(): string | null;
    };
    const status = state.getTransactionStatus();
    if (!error && (!state.readyForQuery || (status !== "I" && status !== null))) void state.end();
  });
  return { pool, db: drizzle(pool, { schema }) };
}

export function getDb(): DbClient {
  globalCache.__homeBarDb ??= connect();
  return globalCache.__homeBarDb.db;
}

export const db: DbClient = new Proxy({} as DbClient, {
  get(_target, property) {
    const client = getDb();
    const value: unknown = Reflect.get(client, property, client);
    return typeof value === "function" ? value.bind(client) : value;
  },
  has: (_target, property) => Reflect.has(getDb(), property),
});

/**
 * Drizzle 0.45 issues BEGIN outside its try block, so a failed BEGIN on a pool never releases the
 * client. Checking the client out here makes the release unconditional. The pool's release hook
 * discards a client that is left busy or inside a transaction.
 */
export async function guardedTransaction<T>(
  work: (tx: DbTransaction) => Promise<T>,
  config?: Parameters<DbClient["transaction"]>[1],
): Promise<T> {
  const pool = (getDb() as unknown as { $client: pg.Pool }).$client;
  const client = await pool.connect();
  try {
    return await drizzle(client, { schema }).transaction(work, config);
  } finally {
    client.release();
  }
}

export async function checkDbReadiness(timeoutMs = 2000): Promise<{ ok: boolean; latencyMs: number }> {
  const startedAt = Date.now();
  let timer: NodeJS.Timeout | undefined;
  let ok = false;
  try {
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error("readiness timeout")), timeoutMs);
    });
    await Promise.race([getDb().execute(sql`SELECT 1`), timeout]);
    ok = true;
  } catch {
    // Driver errors can carry connection details, so only the boolean leaves this function.
  } finally {
    clearTimeout(timer);
  }
  return { ok, latencyMs: Date.now() - startedAt };
}

export async function closeDb(): Promise<void> {
  const connection = globalCache.__homeBarDb;
  delete globalCache.__homeBarDb;
  await connection?.pool.end();
}
