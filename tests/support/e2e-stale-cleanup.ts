// Best-effort removal of what forced-quit e2e runs left behind (#172): SIGKILL, SIGHUP or a second
// Ctrl-C skip the global teardown, and a later run only knows its own run id.
import { lstatSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";

export const STALE_AFTER_MS = 24 * 60 * 60 * 1_000;
/** The only databases ever considered: a run's template and its workers'. */
const DATABASE_PATTERN = "^homebar_(e2etpl|e2e_w)";
const DIRECTORY_PREFIX = "home-bar-e2e-";

export interface SweepOptions {
  /** Only what is older than this is removed. */
  maxAgeMs?: number;
  now?: number;
  /** Where the run directories are. */
  tmpDir?: string;
  /** Narrows the sweep further; it never widens it. The tests use it to leave other runs alone. */
  only?: (name: string) => boolean;
  warn?: (message: string) => void;
}

export interface Queryable {
  query(text: string, values?: unknown[]): Promise<{ rows: Record<string, unknown>[] }>;
}

function settings(options: SweepOptions) {
  return {
    maxAgeMs: STALE_AFTER_MS,
    now: Date.now(),
    tmpDir: tmpdir(),
    only: () => true,
    warn: (message: string) => console.warn(`[e2e cleanup] ${message}`),
    ...options,
  };
}

const reason = (error: unknown) => (error instanceof Error ? error.message : String(error));

/**
 * When the database was created, going by its PG_VERSION file (which takes a superuser, or EXECUTE
 * on pg_stat_file) and otherwise by an ISO timestamp in its comment. Undefined when neither says, and
 * such a database is kept.
 */
async function createdAt(client: Queryable, oid: string, comment: unknown): Promise<number | undefined> {
  try {
    const sql = "SELECT (pg_stat_file('base/' || $1::text || '/PG_VERSION')).modification AS modified";
    const { rows } = await client.query(sql, [oid]);
    const modified = rows[0]?.modified;
    if (modified instanceof Date) return modified.getTime();
  } catch {
    // Not permitted, or the database is gone: the comment is all that is left.
  }
  const stamp = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})/.exec(String(comment ?? ""));
  const time = stamp ? Date.parse(stamp[0]) : NaN;
  return Number.isNaN(time) ? undefined : time;
}

/** Drops the stale e2e databases nobody is connected to, and returns their names. */
export async function sweepStaleDatabases(client: Queryable, options: SweepOptions = {}): Promise<string[]> {
  const { maxAgeMs, now, only, warn } = settings(options);
  const { rows } = await client.query(
    `SELECT d.oid::text AS oid, d.datname AS name, shobj_description(d.oid, 'pg_database') AS comment
       FROM pg_database d
      WHERE d.datname ~ $1 AND NOT EXISTS (SELECT 1 FROM pg_stat_activity a WHERE a.datid = d.oid)`,
    [DATABASE_PATTERN],
  );
  const dropped: string[] = [];
  // By the real clock, not `now`: stalled drops must not each hold up the setup until they time out.
  const deadline = Date.now() + 30_000;
  for (const row of rows) {
    if (Date.now() >= deadline) break;
    const name = String(row.name);
    // The name goes into the statement unquoted, so anything unusual is left alone.
    if (!/^[a-z0-9_]+$/.test(name) || !only(name)) continue;
    const created = await createdAt(client, String(row.oid), row.comment);
    if (created === undefined || now - created <= maxAgeMs) continue;
    try {
      // Without FORCE: a connection made since the listing makes this fail rather than cut it off.
      await client.query(`DROP DATABASE IF EXISTS ${name}`);
      dropped.push(name);
    } catch (error) {
      warn(`could not drop database ${name}: ${reason(error)}`);
    }
  }
  return dropped;
}

/** Removes the stale run directories, never following a symlink, and returns their names. */
export function sweepStaleDirectories(options: SweepOptions = {}): string[] {
  const { maxAgeMs, now, tmpDir, only, warn } = settings(options);
  let names: string[];
  try {
    names = readdirSync(tmpDir);
  } catch (error) {
    warn(`could not list the temporary directory: ${reason(error)}`);
    return [];
  }
  const removed: string[] = [];
  for (const name of names) {
    if (!name.startsWith(DIRECTORY_PREFIX) || !only(name)) continue;
    const path = join(tmpDir, name);
    try {
      const stats = lstatSync(path);
      if (!stats.isDirectory() || now - stats.mtimeMs <= maxAgeMs) continue;
      // A shared /tmp also holds other users' runs.
      if (process.getuid && stats.uid !== process.getuid()) continue;
      rmSync(path, { recursive: true, force: true });
      removed.push(name);
    } catch (error) {
      warn(`could not remove directory ${name}: ${reason(error)}`);
    }
  }
  return removed;
}

/** Sweeps both, on the server `databaseUrl` names. Never throws: a run does not depend on it. */
export async function sweepStaleLeftovers(databaseUrl: string, options: SweepOptions = {}): Promise<void> {
  const { warn } = settings(options);
  sweepStaleDirectories(options);
  try {
    const url = new URL(databaseUrl);
    url.pathname = "/postgres";
    const client = new pg.Client({
      connectionString: url.toString(),
      connectionTimeoutMillis: 5_000,
      query_timeout: 30_000,
    });
    // A dropped connection fails the pending query; unheard, its "error" event would end the process.
    client.on("error", () => {});
    await client.connect();
    try {
      await sweepStaleDatabases(client, options);
    } finally {
      await client.end();
    }
  } catch (error) {
    warn(`could not sweep stale databases: ${reason(error)}`);
  }
}
