// VER-002 T1 (STR-006): the real migrations on a fresh PostgreSQL 16 database.
import { randomBytes, randomUUID } from "node:crypto";

import { eq } from "drizzle-orm";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import * as schema from "@/db/schema";
import { createEphemeralDb, type EphemeralDb } from "../foundation/helpers/pg-fixtures";

const ACCESS_TABLES = [
  "api_tokens",
  "display_pairing_codes",
  "guest_access_policy",
  "idempotency_keys",
  "promotion_display_sessions",
  "rate_limit_buckets",
  "user_profiles",
  "user_sessions",
];

let database: EphemeralDb;
let pool: pg.Pool;
let db: NodePgDatabase<typeof schema>;

const later = () => new Date(Date.now() + 60_000);

const profile = (extra: Partial<schema.NewUserProfileRow> = {}) => ({
  id: randomUUID(),
  googleSub: randomUUID(),
  displayName: "Host",
  ...extra,
});
const session = (userProfileId: string, extra: Partial<schema.NewUserSessionRow> = {}) => ({
  id: randomUUID(),
  userProfileId,
  tokenHash: randomBytes(32),
  deploymentGen: "1",
  expiresAt: later(),
  ...extra,
});
const policy = (extra: Partial<schema.NewGuestAccessPolicyRow> = {}) => ({
  id: 1,
  accessEpoch: 1,
  houseCodeHash: "hash",
  houseCodeCiphertext: randomBytes(24),
  houseCodeNonce: randomBytes(12),
  rotatedByActorType: "bootstrap",
  rotatedByLabel: "System Bootstrap",
  ...extra,
});
const display = (extra: Partial<schema.NewPromotionDisplaySessionRow> = {}) => ({
  id: randomUUID(),
  tokenHash: randomBytes(32),
  pairedByActorType: "cohost_browser",
  pairedByLabel: "Host",
  ...extra,
});
const pairing = (extra: Partial<schema.NewDisplayPairingCodeRow> = {}) => ({
  id: randomUUID(),
  codeHash: randomBytes(32),
  pollSecretHash: randomBytes(32),
  status: "pending",
  expiresAt: later(),
  ...extra,
});
const apiToken = (extra: Partial<schema.NewApiTokenRow> = {}) => ({
  id: randomUUID(),
  tokenPrefix: "abcd1234",
  tokenHash: randomBytes(32),
  label: "agent",
  scope: "read",
  deploymentGen: "1",
  createdByDisplayName: "Host",
  expiresAt: later(),
  ...extra,
});
const bucket = (count: number) => ({ bucketKey: randomUUID(), count, windowStart: new Date() });
const idempotency = (extra: Partial<schema.NewIdempotencyKeyRow> = {}) => ({
  actorKey: "actor",
  idempotencyKey: randomUUID(),
  method: "POST",
  path: "/api/v1/test",
  requestSha256: randomBytes(32),
  statusCode: 201,
  responseBody: { ok: true },
  expiresAt: later(),
  ...extra,
});

/** Drizzle wraps the driver error, so the SQLSTATE and constraint name are on `cause`. */
async function expectViolation(statement: PromiseLike<unknown>, code: string, constraint: string) {
  await expect(Promise.resolve(statement)).rejects.toMatchObject({ cause: { code, constraint } });
}

beforeAll(async () => {
  database = await createEphemeralDb("ver002_schema");
  pool = new pg.Pool({ connectionString: database.url, max: 2 });
  db = drizzle(pool, { schema });
  await migrate(db, { migrationsFolder: "./drizzle" });
}, 60_000);

afterAll(async () => {
  await pool?.end();
  await database?.drop();
});

describe("T1: access and identity migration", () => {
  it("creates all 8 tables", async () => {
    const { rows } = await pool.query(
      "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_name = ANY($1) ORDER BY 1",
      [ACCESS_TABLES],
    );
    expect(rows.map((row) => row.table_name)).toEqual(ACCESS_TABLES);
  });

  it("creates the sort, partial and lookup indexes as specified", async () => {
    const { rows } = await pool.query("SELECT indexname, indexdef FROM pg_indexes WHERE schemaname = 'public'");
    const definitions = Object.fromEntries(
      rows.map((row) => [row.indexname, (row.indexdef as string).split(" USING btree ")[1]]),
    );
    expect(definitions).toMatchObject({
      idx_user_sessions_user_profile_id: "(user_profile_id)",
      idx_user_sessions_active_gen: "(deployment_gen) WHERE (revoked_at IS NULL)",
      idx_promotion_display_sessions_sort: "(created_at DESC, id DESC)",
      idx_promotion_display_sessions_unrevoked: "(created_at DESC, id DESC) WHERE (revoked_at IS NULL)",
      idx_display_pairing_codes_status_expires: "(status, expires_at)",
      idx_api_tokens_sort: "(created_at DESC, id DESC)",
      idx_api_tokens_creator: "(created_by_user_id)",
      idx_api_tokens_unrevoked_gen: "(deployment_gen) WHERE (revoked_at IS NULL)",
      idx_rate_limit_buckets_window_start: "(window_start)",
      idx_idempotency_keys_expires_at: "(expires_at)",
      idempotency_keys_actor_key_idempotency_key_pk: "(actor_key, idempotency_key)",
    });
  });

  it("accepts a valid row in every table and round-trips bytea as Buffer", async () => {
    const [user] = await db.insert(schema.userProfiles).values(profile({ avatarHash16: "0123456789abcdef" })).returning();
    const token = randomBytes(32);
    const row = session(user!.id, { tokenHash: token });
    await db.insert(schema.userSessions).values(row);
    const [found] = await db.select().from(schema.userSessions).where(eq(schema.userSessions.tokenHash, token));
    expect(Buffer.isBuffer(found!.tokenHash)).toBe(true);
    expect(found!.tokenHash.equals(token)).toBe(true);

    await db.insert(schema.guestAccessPolicy).values(policy());
    const displays = await db.insert(schema.promotionDisplaySessions).values(display()).returning();
    expect(displays).toHaveLength(1);
    await db.insert(schema.displayPairingCodes).values(pairing({ handoffNonce: randomBytes(12) }));
    await db.insert(schema.apiTokens).values(apiToken({ createdByUserId: user!.id }));
    await db.insert(schema.rateLimitBuckets).values(bucket(0));
    await db.insert(schema.idempotencyKeys).values(idempotency());
  });

  it("leaves last_check_in_at NULL with no default", async () => {
    const [row] = await db.insert(schema.promotionDisplaySessions).values(display()).returning();
    expect(row!.lastCheckInAt).toBeNull();
    const { rows } = await pool.query(
      `SELECT is_nullable, column_default FROM information_schema.columns
       WHERE table_name = 'promotion_display_sessions' AND column_name = 'last_check_in_at'`,
    );
    expect(rows).toEqual([{ is_nullable: "YES", column_default: null }]);
  });

  const violations: [string, () => PromiseLike<unknown>][] = [
    ["user_profiles_avatar_hash16_check", () => db.insert(schema.userProfiles).values(profile({ avatarHash16: "ZZZZ" }))],
    ["user_profiles_avatar_hash16_check", () => db.insert(schema.userProfiles).values(profile({ avatarHash16: "0123456789ABCDEF" }))],
    ["user_profiles_avatar_hash16_check", () => db.insert(schema.userProfiles).values(profile({ avatarHash16: "0123456789abcde" }))],
    ["user_sessions_token_hash_check", () => db.insert(schema.userSessions).values(session(randomUUID(), { tokenHash: randomBytes(16) }))],
    ["guest_access_policy_id_check", () => db.insert(schema.guestAccessPolicy).values(policy({ id: 2 }))],
    ["guest_access_policy_access_epoch_check", () => db.insert(schema.guestAccessPolicy).values(policy({ accessEpoch: 0 }))],
    ["guest_access_policy_house_code_nonce_check", () => db.insert(schema.guestAccessPolicy).values(policy({ houseCodeNonce: randomBytes(16) }))],
    ["guest_access_policy_rotated_by_actor_type_check", () => db.insert(schema.guestAccessPolicy).values(policy({ rotatedByActorType: "guest" }))],
    ["promotion_display_sessions_token_hash_check", () => db.insert(schema.promotionDisplaySessions).values(display({ tokenHash: randomBytes(16) }))],
    ["promotion_display_sessions_paired_by_actor_type_check", () => db.insert(schema.promotionDisplaySessions).values(display({ pairedByActorType: "bootstrap" }))],
    ["promotion_display_sessions_revoked_reason_check", () => db.insert(schema.promotionDisplaySessions).values(display({ revokedReason: "cli_revoke_all" }))],
    ["display_pairing_codes_code_hash_check", () => db.insert(schema.displayPairingCodes).values(pairing({ codeHash: randomBytes(16) }))],
    ["display_pairing_codes_poll_secret_hash_check", () => db.insert(schema.displayPairingCodes).values(pairing({ pollSecretHash: randomBytes(16) }))],
    ["display_pairing_codes_status_check", () => db.insert(schema.displayPairingCodes).values(pairing({ status: "revoked" }))],
    ["display_pairing_codes_handoff_nonce_check", () => db.insert(schema.displayPairingCodes).values(pairing({ handoffNonce: randomBytes(16) }))],
    ["api_tokens_token_hash_check", () => db.insert(schema.apiTokens).values(apiToken({ tokenHash: randomBytes(16) }))],
    ["api_tokens_scope_check", () => db.insert(schema.apiTokens).values(apiToken({ scope: "owner" }))],
    ["api_tokens_revoked_reason_check", () => db.insert(schema.apiTokens).values(apiToken({ revokedReason: "expired" }))],
    ["rate_limit_buckets_count_check", () => db.insert(schema.rateLimitBuckets).values(bucket(-1))],
    ["idempotency_keys_request_sha256_check", () => db.insert(schema.idempotencyKeys).values(idempotency({ requestSha256: randomBytes(16) }))],
  ];

  it.each(violations)("rejects a violation of %s with 23514", async (constraint, insert) => {
    await expectViolation(insert(), "23514", constraint);
  });

  it("covers every CHECK constraint on the access tables", async () => {
    const { rows } = await pool.query(
      "SELECT conname FROM pg_constraint WHERE contype = 'c' AND conrelid::regclass::text = ANY($1) ORDER BY 1",
      [ACCESS_TABLES],
    );
    expect(rows.map((row) => row.conname)).toEqual([...new Set(violations.map(([name]) => name))].sort());
  });

  it("enforces each unique column and the composite primary key", async () => {
    const { rows } = await pool.query(
      "SELECT conname FROM pg_constraint WHERE contype = 'u' AND conrelid::regclass::text = ANY($1) ORDER BY 1",
      [ACCESS_TABLES],
    );
    expect(rows.map((row) => row.conname)).toEqual([
      "api_tokens_token_hash_unique",
      "display_pairing_codes_code_hash_unique",
      "display_pairing_codes_poll_secret_hash_unique",
      "promotion_display_sessions_token_hash_unique",
      "user_profiles_google_sub_unique",
      "user_sessions_token_hash_unique",
    ]);

    const first = idempotency();
    await db.insert(schema.idempotencyKeys).values(first);
    await db.insert(schema.idempotencyKeys).values({ ...first, actorKey: "other-actor" });
    await expectViolation(
      db.insert(schema.idempotencyKeys).values(first),
      "23505",
      "idempotency_keys_actor_key_idempotency_key_pk",
    );
  });

  it("cascades sessions and keeps token audit history when a profile is deleted", async () => {
    const user = profile();
    await db.insert(schema.userProfiles).values(user);
    await db.insert(schema.userSessions).values(session(user.id));
    const token = apiToken({ createdByUserId: user.id, createdByDisplayName: "Former Host" });
    await db.insert(schema.apiTokens).values(token);

    await db.delete(schema.userProfiles).where(eq(schema.userProfiles.id, user.id));

    const sessions = await db.select().from(schema.userSessions).where(eq(schema.userSessions.userProfileId, user.id));
    expect(sessions).toEqual([]);
    const [kept] = await db.select().from(schema.apiTokens).where(eq(schema.apiTokens.id, token.id));
    expect(kept).toMatchObject({ createdByUserId: null, createdByDisplayName: "Former Host" });
  });

  it("keeps a pairing code and clears its reference when the display session is deleted", async () => {
    const screen = display();
    await db.insert(schema.promotionDisplaySessions).values(screen);
    const code = pairing({ status: "claimed", displaySessionId: screen.id });
    await db.insert(schema.displayPairingCodes).values(code);

    await db.delete(schema.promotionDisplaySessions).where(eq(schema.promotionDisplaySessions.id, screen.id));

    const [kept] = await db.select().from(schema.displayPairingCodes).where(eq(schema.displayPairingCodes.id, code.id));
    expect(kept).toMatchObject({ displaySessionId: null });
  });
});
