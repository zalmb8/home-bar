// Checks that a server Playwright did not start (E2E_BASE_URL) is the one the tests think it is
// (#137). Takes addresses as arguments, so it can be tested without Playwright.
import { randomInt } from "node:crypto";
import { readFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { v7 as uuidv7 } from "uuid";

import { generateOpaqueToken, sha256Bytes } from "../../src/modules/access/crypto";
import { withClient } from "../foundation/helpers/pg-fixtures";

const REQUEST_TIMEOUT_MS = 10_000;

/**
 * Throws unless the server at `origin` reads the database at `databaseUrl`: a signed-in session is
 * seeded there, the server is asked who it belongs to, and the rows are removed again.
 */
export async function assertServerUsesDatabase(origin: string, databaseUrl: string): Promise<void> {
  const profileId = uuidv7();
  const token = generateOpaqueToken();
  await withClient(databaseUrl, async (client) => {
    try {
      await client.query("INSERT INTO user_profiles (id, google_sub, display_name) VALUES ($1, $2, 'E2E probe')", [
        profileId,
        `e2e-probe-${profileId}`,
      ]);
      await client.query(
        "INSERT INTO user_sessions (id, user_profile_id, token_hash, deployment_gen, expires_at) VALUES ($1, $2, $3, $4, now() + interval '5 minutes')",
        [uuidv7(), profileId, sha256Bytes(token), process.env.COHOST_SESSION_GENERATION ?? "1"],
      );
      const response = await fetch(`${origin}/api/v1/auth/session`, {
        headers: { cookie: `hb_identity=${token}`, "x-forwarded-for": "127.0.0.1" },
        redirect: "manual",
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      }).catch((error) => {
        throw new Error(`the E2E_BASE_URL server at ${origin} did not answer`, { cause: error });
      });
      const body = (await response.json().catch(() => null)) as { user?: { id?: string } | null } | null;
      if (response.status !== 200 || body?.user?.id !== profileId) {
        throw new Error(
          `the E2E_BASE_URL server at ${origin} does not see a session seeded in TEST_DATABASE_URL ` +
            `(HTTP ${response.status}), so no test was run. Start it with that database as its DATABASE_URL, ` +
            "and the same COHOST_SESSION_GENERATION as the tests.",
        );
      }
    } finally {
      // The session goes with its profile.
      await client.query("DELETE FROM user_profiles WHERE id = $1", [profileId]);
    }
  });
}

/**
 * The server log, once it holds a line this call made the server write. A log left over from an
 * earlier run, or one no longer being written (a stopped `docker logs -f`), never gets it, and this
 * throws.
 */
export async function readLiveServerLog(origin: string, logFile: string, timeoutMs = 5_000): Promise<string> {
  // A cancelled sign-in is logged with its request ID, needs no network and touches no row. The
  // server picks the ID and returns it. A new address each time stays clear of the rate limit.
  const response = await fetch(`${origin}/auth/google/callback?error=access_denied`, {
    headers: { "x-forwarded-for": `198.18.${randomInt(256)}.${randomInt(1, 255)}` },
    redirect: "manual",
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  const requestId = response.headers.get("x-request-id");
  if (!requestId) throw new Error(`the server gave no X-Request-Id (HTTP ${response.status}) to look for in its log`);

  const deadline = Date.now() + timeoutMs;
  for (;;) {
    let log = "";
    try {
      log = readFileSync(logFile, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    if (log.includes(requestId)) return log;
    if (Date.now() > deadline) {
      throw new Error("E2E_SERVER_LOG has no output from this run: name the file the running server writes to");
    }
    await sleep(50);
  }
}
