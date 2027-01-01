// VER-002 T1 (STR-006) and T2, T3 and startup hooks (STR-007) on a fresh, migrated PostgreSQL 18 database.
import { randomBytes, randomInt, randomUUID } from "node:crypto";
import { format } from "node:util";

import { eq } from "drizzle-orm";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import pg from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import * as schema from "@/db/schema";
import { resetEnvForTest } from "@/env";
import { bootstrapGuestAccessPolicy, reconcileApiTokenGeneration } from "@/modules/access/bootstrap";
import { decryptHouseCode, verifyHouseCode } from "@/modules/access/crypto";
import {
  createMigratedDb,
  createEphemeralDb,
  type EphemeralDb,
} from "../foundation/helpers/pg-fixtures";
import { createLeakAudit } from "./support/leak-scanner";

// Passes through to the real function; the spy proves how the code generator draws.
vi.mock("node:crypto", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:crypto")>();
  return { ...actual, randomInt: vi.fn(actual.randomInt) };
});

const ENV = {
  APP_ENV: "test",
  APP_ORIGIN: "http://127.0.0.1:3000",
  APP_SIGNING_SECRET: "11".repeat(32),
  GOOGLE_CLIENT_ID: "test-client",
  GOOGLE_CLIENT_SECRET: "test-secret",
};

const ACCESS_TABLES = [
  "api_tokens",
  "display_pairing_codes",
  "guest_access_policy",
  "idempotency_keys",
  "printed_guest_codes",
  "promotion_display_sessions",
  "rate_limit_buckets",
  "user_profiles",
  "user_sessions",
];

let database: EphemeralDb;
let pool: pg.Pool;
let db: NodePgDatabase<typeof schema>;
const audit = createLeakAudit();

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
const printed = (extra: Partial<schema.NewPrintedGuestCodeRow> = {}) => ({
  id: randomUUID(),
  label: "Bar sign",
  accessEpoch: 1,
  createdByLabel: "Host",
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
  database = await createMigratedDb("ver002_schema");
  pool = new pg.Pool({ connectionString: database.url, max: 2 });
  db = drizzle(pool, { schema });
}, 60_000);

afterAll(async () => {
  await pool?.end();
  await database?.drop();
});

afterEach(async () => {
  await audit.assertClean(db);
});

describe("T1: access and identity migration", () => {
  it("creates all 9 tables", async () => {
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
      idx_printed_guest_codes_sort: "(created_at DESC, id DESC)",
      idx_printed_guest_codes_unrevoked: "(created_at DESC, id DESC) WHERE (revoked_at IS NULL)",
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
    await db.insert(schema.displayPairingCodes).values(
      pairing({ status: "approved", handoffCiphertext: randomBytes(32), handoffNonce: randomBytes(12) }),
    );
    await db.insert(schema.apiTokens).values(apiToken({ createdByUserId: user!.id }));
    await db.insert(schema.printedGuestCodes).values(printed({ createdByUserId: user!.id }));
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
    ["display_pairing_codes_handoff_nonce_check", () => db.insert(schema.displayPairingCodes).values(pairing({ status: "approved", handoffCiphertext: randomBytes(32), handoffNonce: randomBytes(16) }))],
    ["display_pairing_codes_handoff_state_check", () => db.insert(schema.displayPairingCodes).values(pairing({ handoffCiphertext: randomBytes(32), handoffNonce: randomBytes(12) }))],
    ["display_pairing_codes_handoff_state_check", () => db.insert(schema.displayPairingCodes).values(pairing({ status: "approved", handoffNonce: randomBytes(12) }))],
    ["display_pairing_codes_handoff_state_check", () => db.insert(schema.displayPairingCodes).values(pairing({ status: "approved", handoffCiphertext: randomBytes(32) }))],
    ["api_tokens_token_hash_check", () => db.insert(schema.apiTokens).values(apiToken({ tokenHash: randomBytes(16) }))],
    ["api_tokens_scope_check", () => db.insert(schema.apiTokens).values(apiToken({ scope: "owner" }))],
    ["api_tokens_revoked_reason_check", () => db.insert(schema.apiTokens).values(apiToken({ revokedReason: "expired" }))],
    ["printed_guest_codes_label_check", () => db.insert(schema.printedGuestCodes).values(printed({ label: "" }))],
    ["printed_guest_codes_access_epoch_check", () => db.insert(schema.printedGuestCodes).values(printed({ accessEpoch: 0 }))],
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

/** Captures console output and returns it with the lines that were written. */
async function captureLogs<T>(work: () => Promise<T>): Promise<{ result: T; logs: string }> {
  const lines: string[] = [];
  const spies = (["log", "info", "warn", "error", "debug"] as const).map((method) =>
    vi.spyOn(console, method).mockImplementation((...args: unknown[]) => void lines.push(format(...args))),
  );
  try {
    return { result: await work(), logs: lines.join("\n") };
  } finally {
    for (const spy of spies) spy.mockRestore();
    audit.logs.push(...lines);
  }
}

const readPolicy = async () => {
  const rows = await db.select().from(schema.guestAccessPolicy);
  expect(rows).toHaveLength(1);
  return rows[0]!;
};

function secretsOf(row: schema.GuestAccessPolicyRow): string[] {
  const code = decryptHouseCode(row.houseCodeCiphertext, row.houseCodeNonce);
  const bytes = [row.houseCodeCiphertext, row.houseCodeNonce];
  return [code, row.houseCodeHash, ...bytes.flatMap((b) => [b.toString("hex"), b.toString("base64")])];
}

describe("T2: GuestAccessPolicy bootstrap", () => {
  beforeAll(async () => {
    for (const [name, value] of Object.entries({ ...ENV, DATABASE_URL: database.url })) vi.stubEnv(name, value);
    resetEnvForTest();
    await db.delete(schema.guestAccessPolicy);
  });

  afterAll(() => {
    vi.unstubAllEnvs();
    resetEnvForTest();
  });

  const seededAt = new Date("2026-03-01T12:00:00.123Z");
  const seededEpoch = seededAt.getTime();

  it("seeds exactly one row under concurrent calls and logs no secret", async () => {
    vi.mocked(randomInt).mockClear();
    const { result, logs } = await captureLogs(() =>
      Promise.all([bootstrapGuestAccessPolicy(db, seededAt), bootstrapGuestAccessPolicy(db, seededAt)]),
    );

    expect(result.map((r) => r.bootstrapped).sort()).toEqual([false, true]);
    expect(result.map((r) => r.accessEpoch)).toEqual([seededEpoch, seededEpoch]);
    const row = await readPolicy();
    expect(row).toMatchObject({
      id: 1,
      accessEpoch: seededEpoch,
      rotatedByActorType: "bootstrap",
      rotatedByActorId: null,
      rotatedByLabel: "System Bootstrap",
    });
    const code = decryptHouseCode(row.houseCodeCiphertext, row.houseCodeNonce);
    expect(code).toMatch(/^[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{4}-[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{4}$/);
    await expect(verifyHouseCode(code, row.houseCodeHash)).resolves.toBe(true);
    audit.houseCode(code);
    // Eight draws per call, each over the whole 31-character alphabet.
    expect(vi.mocked(randomInt).mock.calls).toEqual(Array.from({ length: 16 }, () => [31]));
    expect(logs).toBe(`{"event":"guest_access_policy_bootstrapped","accessEpoch":${seededEpoch}}`);
    for (const secret of secretsOf(row)) expect(logs).not.toContain(secret);
  });

  it("is a no-op on a later call", async () => {
    const before = await readPolicy();
    const { result, logs } = await captureLogs(() =>
      bootstrapGuestAccessPolicy(db, new Date(seededEpoch + 60_000)),
    );
    expect(result).toEqual({ bootstrapped: false, accessEpoch: seededEpoch });
    expect(logs).toBe("");
    expect(await readPolicy()).toEqual(before);
  });
});

describe("T3: API_TOKEN_GENERATION reconciliation", () => {
  it("revokes old-generation tokens, expired ones included, and nothing else", async () => {
    await db.delete(schema.apiTokens);
    const active = apiToken();
    const expired = apiToken({ expiresAt: new Date(Date.now() - 60_000) });
    const current = apiToken({ deploymentGen: "2" });
    const earlier = new Date("2026-01-01T00:00:00Z");
    const alreadyRevoked = apiToken({ revokedAt: earlier, revokedReason: "individual" });
    await db.insert(schema.apiTokens).values([active, expired, current, alreadyRevoked]);

    const now = new Date("2026-02-01T00:00:00Z");
    const { result, logs } = await captureLogs(() => reconcileApiTokenGeneration(db, "2", now));

    expect(result).toEqual({ revokedCount: 2 });
    const rows = new Map((await db.select().from(schema.apiTokens)).map((row) => [row.id, row]));
    for (const { id } of [active, expired]) {
      expect(rows.get(id)).toMatchObject({ revokedAt: now, revokedReason: "deployment_kill_switch" });
    }
    expect(rows.get(current.id)).toMatchObject({ revokedAt: null, revokedReason: null });
    expect(rows.get(alreadyRevoked.id)).toMatchObject({ revokedAt: earlier, revokedReason: "individual" });
    expect(logs).toBe('{"event":"api_token_generation_reconciled","revokedCount":2}');
  });
});

describe("startup hooks", () => {
  const signals = ["SIGTERM", "SIGINT"] as const;

  /** Runs register() in a fresh module graph, then undoes its process-wide side effects. */
  async function boot(url: string) {
    const saved = signals.map((signal) => [signal, process.rawListeners(signal)] as const);
    const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
    const env = { ...ENV, DATABASE_URL: url, NEXT_RUNTIME: "nodejs", SKIP_STARTUP_CHECKS: "true" };
    for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
    vi.resetModules();
    try {
      const { register } = await import("@/instrumentation");
      const { logs } = await captureLogs(register);
      const { closeDb } = await import("@/db");
      await closeDb();
      return { logs, exitCodes: exit.mock.calls.map(([code]) => code) };
    } finally {
      for (const [signal, listeners] of saved) {
        process.removeAllListeners(signal);
        for (const listener of listeners) process.on(signal, listener as NodeJS.SignalsListener);
      }
      exit.mockRestore();
      vi.unstubAllEnvs();
      resetEnvForTest();
    }
  }

  it("runs bootstrap, then reconciliation", async () => {
    const target = await createMigratedDb("ver002_boot");
    try {
      const { logs, exitCodes } = await boot(target.url);
      expect(exitCodes).toEqual([]);
      expect(logs.split("\n")).toEqual([
        expect.stringMatching(/^\{"event":"guest_access_policy_bootstrapped","accessEpoch":\d{13}\}$/),
        '{"event":"api_token_generation_reconciled","revokedCount":0}',
      ]);
    } finally {
      await target.drop();
    }
  }, 60_000);

  it("aborts boot when bootstrap fails", async () => {
    const unmigrated = await createEphemeralDb("ver002_boot_fail");
    try {
      const { logs, exitCodes } = await boot(unmigrated.url);
      expect(exitCodes).toEqual([1]);
      expect(logs).toContain('[startup] hook "guest-access-policy-bootstrap" failed');
      expect(logs).toContain("[startup] boot aborted: Error (42P01)");
      expect(logs).not.toMatch(/postgres(ql)?:\/\/|insert into/i);
    } finally {
      await unmigrated.drop();
    }
  });

  it("only warns when reconciliation fails", async () => {
    const target = await createMigratedDb("ver002_boot_warn");
    try {
      const client = new pg.Client({ connectionString: target.url });
      await client.connect();
      await client.query("DROP TABLE api_tokens CASCADE");
      await client.end();

      const { logs, exitCodes } = await boot(target.url);
      expect(exitCodes).toEqual([]);
      expect(logs).toContain('{"event":"api_token_generation_reconcile_failed","code":"42P01"}');
      expect(logs).not.toMatch(/postgres(ql)?:\/\/|update "api_tokens"/i);
    } finally {
      await target.drop();
    }
  }, 60_000);
});
