// Emergency revocation CLI (STR-005). Needs only DATABASE_URL, so it deliberately does not use
// getEnv(). It must never gain a token-minting subcommand (ADR-002 §5.2).
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import pg from "pg";

const USAGE = `Usage:
  homebar auth signout-all-cohosts [--json]
  homebar auth revoke-all-api-tokens [--json]`;

const MAX_STATEMENT_TIMEOUT_MS = 3000;
const MIN_STATEMENT_TIMEOUT_MS = 500;

export type CliDeps = {
  env?: NodeJS.ProcessEnv;
  stdout?: (line: string) => void;
  stderr?: (line: string) => void;
  createPool?: (config: pg.PoolConfig) => pg.Pool;
};

export type SignoutResult = {
  command: "auth.signout-all-cohosts";
  revokedCount: number;
  executedAt: string;
  nextStep: string;
};

export type RevokeTokensResult = {
  command: "auth.revoke-all-api-tokens";
  revokedCount: number;
  revokedReason: "cli_revoke_all";
  executedAt: string;
  nextStep: string;
};

const rotationStep = (variable: string) =>
  `Rotate ${variable} in deployment config (e.g. Railway variables) to enforce a deployment-level hard kill switch.`;

const utcSeconds = () => new Date().toISOString().replace(/\.\d{3}Z$/, "Z");

/** Runs one UPDATE ... RETURNING in its own transaction and reports how many rows it changed. */
async function updateInTransaction(pool: pg.Pool, statement: string): Promise<number> {
  const client = await pool.connect();
  let failed = false;
  try {
    await client.query("BEGIN");
    const result = await client.query(statement);
    await client.query("COMMIT");
    return result.rows.length;
  } catch (error) {
    failed = true;
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    // A client that failed is discarded: its transaction state is unknown.
    client.release(failed);
  }
}

export async function runSignoutAllCohosts(pool: pg.Pool): Promise<SignoutResult> {
  const revokedCount = await updateInTransaction(
    pool,
    "UPDATE public.user_sessions SET revoked_at = NOW() WHERE revoked_at IS NULL RETURNING id",
  );
  return {
    command: "auth.signout-all-cohosts",
    revokedCount,
    executedAt: utcSeconds(),
    nextStep: rotationStep("COHOST_SESSION_GENERATION"),
  };
}

export async function runRevokeAllApiTokens(pool: pg.Pool): Promise<RevokeTokensResult> {
  const revokedCount = await updateInTransaction(
    pool,
    "UPDATE public.api_tokens SET revoked_at = NOW(), revoked_reason = 'cli_revoke_all' WHERE revoked_at IS NULL RETURNING id",
  );
  return {
    command: "auth.revoke-all-api-tokens",
    revokedCount,
    revokedReason: "cli_revoke_all",
    executedAt: utcSeconds(),
    nextStep: rotationStep("API_TOKEN_GENERATION"),
  };
}

function statementTimeout(raw: string | undefined): number {
  const value = raw?.trim() ? Number(raw) : NaN;
  if (!Number.isFinite(value)) return MAX_STATEMENT_TIMEOUT_MS;
  return Math.min(MAX_STATEMENT_TIMEOUT_MS, Math.max(MIN_STATEMENT_TIMEOUT_MS, Math.trunc(value)));
}

/** Only the SQLSTATE or system error code: driver messages can echo connection details. */
function errorCode(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" && /^[A-Z0-9_]{1,40}$/.test(code) ? ` (${code})` : "";
}

/** Returns the process exit code: 0 success, 1 configuration or database failure, 2 usage. */
export async function runCli(argv: readonly string[], deps: CliDeps = {}): Promise<number> {
  const {
    env = process.env,
    stdout = (line: string) => console.log(line),
    stderr = (line: string) => console.error(line),
    createPool = (config: pg.PoolConfig) => new pg.Pool(config),
  } = deps;

  const [group, subcommand, ...flags] = argv;
  const known = subcommand === "signout-all-cohosts" || subcommand === "revoke-all-api-tokens";
  // Arguments are never echoed: a mistyped one could be a pasted secret.
  if (group !== "auth" || !known || flags.length > 1 || (flags.length === 1 && flags[0] !== "--json")) {
    stderr(USAGE);
    return 2;
  }
  const json = flags.length === 1;

  const connectionString = env.DATABASE_URL;
  if (!connectionString) {
    stderr("homebar: DATABASE_URL is not set");
    return 1;
  }

  const timeout = statementTimeout(env.DB_STATEMENT_TIMEOUT_MS);
  let pool: pg.Pool | undefined;
  try {
    pool = createPool({
      connectionString,
      max: 1,
      connectionTimeoutMillis: MAX_STATEMENT_TIMEOUT_MS,
      statement_timeout: timeout,
      // Backstop for a server that stops answering; the margin lets PostgreSQL cancel first.
      query_timeout: timeout + 250,
    });
    pool.on("error", () => {});
    // A checked-out client has no listener of its own: a dropped connection would crash Node.
    pool.on("connect", (client) => client.on("error", () => {}));

    if (subcommand === "signout-all-cohosts") {
      const result = await runSignoutAllCohosts(pool);
      stdout(
        json
          ? JSON.stringify(result)
          : `Revoked ${result.revokedCount} user session(s).\n${result.nextStep}`,
      );
    } else {
      const result = await runRevokeAllApiTokens(pool);
      stdout(
        json
          ? JSON.stringify(result)
          : `Revoked ${result.revokedCount} API token(s).\n${result.nextStep}`,
      );
    }
    return 0;
  } catch (error) {
    stderr(`homebar: database operation failed${errorCode(error)}`);
    return 1;
  } finally {
    await pool?.end().catch(() => {});
  }
}

/** True when this file is the script Node was started with, including through a symlink. */
function isEntrypoint(): boolean {
  const script = process.argv[1];
  if (!script) return false;
  try {
    return realpathSync(script) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isEntrypoint()) {
  process.exitCode = await runCli(process.argv.slice(2));
}
