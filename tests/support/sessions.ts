// Test-only seeding of sessions and credentials for Playwright: rows go straight into the database
// the server under test uses, and the matching cookies onto the browser context. Never imported by src/.
import { randomBytes } from "node:crypto";
import type { BrowserContext } from "@playwright/test";
import pg from "pg";
import { v7 as uuidv7 } from "uuid";

import { assertTestDatabaseUrl } from "../../scripts/test-database-url.mjs";
import {
  decryptHouseCode,
  generateApiToken,
  generateOpaqueToken,
  sha256Bytes,
  signGuestPassToken,
} from "../../src/modules/access/crypto";
import { ORIGIN } from "./server";

export { ORIGIN };

// The same fixed values server-env.ts gives the server, for the variables it does not require.
Object.assign(process.env, {
  APP_ENV: "test",
  APP_ORIGIN: ORIGIN,
  GOOGLE_CLIENT_ID: "test-client",
  GOOGLE_CLIENT_SECRET: "test-secret",
  DATABASE_URL: process.env.TEST_DATABASE_URL,
});

export const coHostEmail = () => process.env.COHOST_ALLOWLIST!.split(",")[0]!.trim().toLowerCase();

const DAY_MS = 86_400_000;
let pool: pg.Pool | undefined;

/** These helpers delete and overwrite rows, so they refuse any database not named as a test database. */
export function disposableDatabaseUrl(): string {
  return assertTestDatabaseUrl(process.env.TEST_DATABASE_URL, "TEST_DATABASE_URL");
}

export async function query<T extends pg.QueryResultRow>(text: string, values: unknown[] = []): Promise<T[]> {
  pool ??= new pg.Pool({ connectionString: disposableDatabaseUrl(), max: 2 });
  return (await pool.query<T>(text, values)).rows;
}

export async function closeSeedDb(): Promise<void> {
  await pool?.end();
  pool = undefined;
}

/** Empties the access tables these tests write. Only ever run against the disposable test database. */
export async function resetAccessState(): Promise<void> {
  // DELETE, not TRUNCATE: other epics' tables hold foreign keys into these.
  const tables = [
    "display_pairing_codes",
    "promotion_display_sessions",
    "api_tokens",
    "user_sessions",
    "rate_limit_buckets",
    "idempotency_keys",
    "printed_guest_codes",
  ];
  for (const table of tables) await query(`DELETE FROM ${table}`);
  await query("DELETE FROM user_profiles WHERE google_sub LIKE 'e2e-%'");
}

const setCookie = (context: BrowserContext, name: string, value: string) =>
  context.addCookies([{ name, value, url: ORIGIN }]);

export async function seedProfile(displayName: string, email: string, avatarHash16: string | null = null) {
  const id = uuidv7();
  await query(
    "INSERT INTO user_profiles (id, google_sub, display_name, verified_email, avatar_hash16) VALUES ($1, $2, $3, $4, $5)",
    [id, `e2e-${id}`, displayName, email, avatarHash16],
  );
  return id;
}

/** A new browser session for an existing profile. */
export async function signIn(context: BrowserContext, userProfileId: string) {
  const raw = generateOpaqueToken();
  const id = uuidv7();
  await query(
    "INSERT INTO user_sessions (id, user_profile_id, token_hash, deployment_gen, expires_at) VALUES ($1, $2, $3, $4, $5)",
    [id, userProfileId, sha256Bytes(raw), process.env.COHOST_SESSION_GENERATION ?? "1", new Date(Date.now() + DAY_MS)],
  );
  await setCookie(context, "hb_identity", raw);
  return id;
}

/** `COHOST_BROWSER` */
export async function signInCoHost(context: BrowserContext, displayName = "Casey Host") {
  const userProfileId = await seedProfile(displayName, coHostEmail());
  return { userProfileId, sessionId: await signIn(context, userProfileId) };
}

/** `BAR_GUEST_AUTH_LOCKED`: signed in with Google, not allowlisted, no Guest Pass. */
export async function signInLockedGuest(
  context: BrowserContext,
  options: { displayName?: string; email?: string; avatarHash16?: string } = {},
) {
  const { displayName = "Riley Guest", email = "e2e-guest@example.com", avatarHash16 = null } = options;
  const userProfileId = await seedProfile(displayName, email, avatarHash16);
  return { userProfileId, sessionId: await signIn(context, userProfileId) };
}

export async function accessEpoch(): Promise<number> {
  const [row] = await query<{ access_epoch: string }>("SELECT access_epoch FROM guest_access_policy WHERE id = 1");
  return Number(row!.access_epoch);
}

/** `GUEST_PASS` */
export async function addGuestPass(context: BrowserContext) {
  const iat = Math.floor(Date.now() / 1000);
  const token = signGuestPassToken({ v: 1, ep: await accessEpoch(), iat, exp: iat + 3600, src: "code" });
  await setCookie(context, "hb_guest_pass", token);
}

export async function houseCode(): Promise<string> {
  const [row] = await query<{ house_code_ciphertext: Buffer; house_code_nonce: Buffer }>(
    "SELECT house_code_ciphertext, house_code_nonce FROM guest_access_policy WHERE id = 1",
  );
  return decryptHouseCode(row!.house_code_ciphertext, row!.house_code_nonce);
}

/** A paired display; with `context`, that browser holds its `hb_display` cookie. */
export async function seedDisplay(label: string, context?: BrowserContext): Promise<string> {
  const raw = generateOpaqueToken();
  const id = uuidv7();
  await query(
    "INSERT INTO promotion_display_sessions (id, token_hash, label, paired_by_actor_type, paired_by_label) VALUES ($1, $2, $3, 'cohost_browser', 'Casey Host')",
    [id, sha256Bytes(raw), label],
  );
  if (context) await setCookie(context, "hb_display", raw);
  return id;
}

export async function seedPairingCode(code: string): Promise<void> {
  await query(
    "INSERT INTO display_pairing_codes (id, code_hash, poll_secret_hash, status, expires_at) VALUES ($1, $2, $3, 'pending', $4)",
    [uuidv7(), sha256Bytes(code), randomBytes(32), new Date(Date.now() + 600_000)],
  );
}

/** An active token whose creator is no longer on the allowlist. */
export async function seedFormerCoHostToken(label: string, email: string): Promise<void> {
  const userProfileId = await seedProfile("Frankie Former", email);
  const { tokenPrefix, tokenHash } = generateApiToken();
  await query(
    `INSERT INTO api_tokens (id, token_prefix, token_hash, label, scope, deployment_gen, created_by_user_id,
       created_by_display_name, expires_at) VALUES ($1, $2, $3, $4, 'read', $5, $6, 'Frankie Former', $7)`,
    [
      uuidv7(),
      tokenPrefix,
      tokenHash,
      label,
      process.env.API_TOKEN_GENERATION ?? "1",
      userProfileId,
      new Date(Date.now() + DAY_MS),
    ],
  );
}
