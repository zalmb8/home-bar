import { sql } from "drizzle-orm";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import pg from "pg";

import { getEnv } from "@/env";
import { loggableErrorCode } from "@/lib/http/errors";
import * as schema from "./schema";

export type DbClient = NodePgDatabase<typeof schema>;
export type DbTransaction = Parameters<Parameters<DbClient["transaction"]>[0]>[0];
export type DbExecutor = DbClient | DbTransaction;

type Connection = { pool: pg.Pool; db: DbClient };

// On globalThis in every environment: Next bundles instrumentation and route handlers separately,
// and closeDb() must drain the pool the routes use. It also survives HMR reloads in development.
const globalCache = globalThis as typeof globalThis & {
  __homeBarDb?: Connection;
  __homeBarDbProbe?: Promise<boolean>;
};

function connect(): Connection {
  const env = getEnv();
  const pool = new pg.Pool({
    connectionString: env.DATABASE_URL,
    max: 10,
    // #141: probes let the OS notice a silently dropped network path, which frees the slot of a
    // connection that would otherwise wait on a dead socket.
    keepAlive: true,
    keepAliveInitialDelayMillis: 10_000,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 3_000,
    statement_timeout: env.DB_STATEMENT_TIMEOUT_MS,
    // The client timer starts before the server's. The margin lets PostgreSQL cancel first, so
    // callers get SQLSTATE 57014; this remains the backstop for a server that stops answering.
    query_timeout: env.DB_STATEMENT_TIMEOUT_MS + 250,
    // Bounds a transaction whose callback hangs between statements, which neither timer above sees.
    // 10s clears the longest legitimate in-transaction wait (the 5s locked avatar delete).
    idle_in_transaction_session_timeout: 10_000,
  });
  // pg-pool listens only while a client is idle. Without this, a connection that drops while
  // checked out (the timeout above does that) is an unhandled 'error' event.
  pool.on("connect", (client) => {
    client.on("error", (error: Error) => {
      console.error(`[db] client connection error (${loggableErrorCode(error) ?? "unknown"})`);
    });
  });
  // Without a listener, a dropped idle connection crashes the process. The client listener above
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
 *
 * A callback that never settles would still hold the slot after PostgreSQL ended its session, so a
 * connection error also ends the wait. The late callback keeps only the dead client, which the pool
 * has removed: its queries fail.
 */
export async function guardedTransaction<T>(
  work: (tx: DbTransaction) => Promise<T>,
  config?: Parameters<DbClient["transaction"]>[1],
  database: DbClient = getDb(),
): Promise<T> {
  const pool = (database as unknown as { $client: pg.Pool }).$client;
  const client = await pool.connect();
  let onError!: (cause: Error) => void;
  const connectionLost = new Promise<never>((_resolve, reject) => {
    // Deferred, so a transaction that is failing on a query of its own rejects first with that error.
    // pg's wording for a dead client, so callers answer 503; the cause keeps the SQLSTATE.
    onError = (cause) =>
      void setImmediate(reject, new Error("Client has encountered a connection error and is not queryable", { cause }));
    client.on("error", onError);
  });
  try {
    return await Promise.race([drizzle(client, { schema }).transaction(work, config), connectionLost]);
  } finally {
    client.off("error", onError);
    client.release();
  }
}

/**
 * The `SELECT 1` now in flight, or a new one. /api/health is unauthenticated, so a burst against a
 * slow database must not fill the pool. The probe is dropped when its query settles, never cached,
 * and not when a caller stops waiting: a query still running still holds its connection.
 * connectionTimeoutMillis, then query_timeout, bound it.
 */
function readinessProbe(): Promise<boolean> {
  if (globalCache.__homeBarDbProbe) return globalCache.__homeBarDbProbe;
  const probe: Promise<boolean> = (async () => {
    await getDb().execute(sql`SELECT 1`);
    return true;
  })()
    // Driver errors can carry connection details, so only the boolean leaves this function.
    .catch(() => false)
    .finally(() => {
      // closeDb() may have dropped this probe and a newer one may have taken its place.
      if (globalCache.__homeBarDbProbe === probe) delete globalCache.__homeBarDbProbe;
    });
  globalCache.__homeBarDbProbe = probe;
  return probe;
}

export async function checkDbReadiness(timeoutMs = 2000): Promise<{ ok: boolean; latencyMs: number }> {
  const startedAt = Date.now();
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), timeoutMs);
  });
  const ok = await Promise.race([readinessProbe(), timeout]);
  clearTimeout(timer);
  return { ok, latencyMs: Date.now() - startedAt };
}

export async function closeDb(): Promise<void> {
  const connection = globalCache.__homeBarDb;
  delete globalCache.__homeBarDb;
  delete globalCache.__homeBarDbProbe;
  await connection?.pool.end();
}
