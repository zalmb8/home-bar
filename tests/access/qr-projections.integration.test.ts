// VER-002 T6 and T7.
import { randomUUID } from "node:crypto";

import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import * as schema from "@/db/schema";
import { resetEnvForTest } from "@/env";
import { bootstrapGuestAccessPolicy } from "@/modules/access/bootstrap";
import { verifyRollingQrToken } from "@/modules/access/crypto";
import * as projections from "@/modules/access/projections";
import type { AuthContext, PrincipalType } from "@/modules/access/types";
import { createMigratedDb, type EphemeralDb } from "../foundation/helpers/pg-fixtures";
import { createLeakAudit } from "./support/leak-scanner";

const PUBLIC_KEYS = ["avatarHash16", "createdAt", "displayName", "googleSub", "id", "updatedAt"];
const hostId = "01930000-0000-7000-8000-000000000001";
const guestId = "01930000-0000-7000-8000-000000000002";
const noEmailId = "01930000-0000-7000-8000-000000000003";
const c1 = randomUUID();
const c2 = randomUUID();

let database: EphemeralDb;
let pool: pg.Pool;
let db: NodePgDatabase<typeof schema>;
const statements: string[] = [];
const audit = createLeakAudit();

function useAllowlist(value: string) {
  vi.stubEnv("COHOST_ALLOWLIST", value);
  resetEnvForTest();
}

const context = (principalType: PrincipalType, extra: Partial<AuthContext> = {}): AuthContext => ({
  principalType,
  userProfileId: null,
  userSessionId: null,
  displayName: null,
  isCoHost: false,
  hasGuestAccess: false,
  guestPassEpoch: null,
  guestPassExpiresAt: null,
  displaySessionId: null,
  apiTokenId: null,
  apiTokenScope: null,
  requestId: "req_test",
  setCookieHeaders: [],
  rateLimitHeaders: {},
  ...extra,
});
const display = context("DISPLAY_SESSION", { displaySessionId: randomUUID() });

beforeAll(async () => {
  database = await createMigratedDb("ver002_qr");
  const env = {
    DATABASE_URL: database.url,
    APP_ENV: "test",
    APP_ORIGIN: "http://127.0.0.1:3000",
    APP_SIGNING_SECRET: "33".repeat(32),
    GOOGLE_CLIENT_ID: "test-client",
    GOOGLE_CLIENT_SECRET: "test-secret",
  };
  for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
  useAllowlist("host@example.com");
  pool = new pg.Pool({ connectionString: database.url, max: 2 });
  db = drizzle(pool, { schema, logger: { logQuery: (query) => statements.push(query) } });
  await db.insert(schema.userProfiles).values([
    // Inserted out of id order, so the export ordering is observable.
    { id: guestId, googleSub: "sub-guest", displayName: "Guest", verifiedEmail: "guest@example.com" },
    { id: noEmailId, googleSub: "sub-none", displayName: "Restored" },
    {
      id: hostId,
      googleSub: "sub-host",
      displayName: "Host",
      verifiedEmail: "host@example.com",
      avatarHash16: "0123456789abcdef",
      createdAt: new Date("2026-01-02T03:04:05.678Z"),
    },
  ]);
}, 60_000);

afterAll(async () => {
  vi.unstubAllEnvs();
  resetEnvForTest();
  await pool?.end();
  await database?.drop();
});

beforeEach(() => void audit.captureConsole());

afterEach(async () => {
  vi.restoreAllMocks();
  await audit.assertClean(db);
});

describe("T6: rolling QR minting", () => {
  it("fails closed with a retryable 503 while the policy row is missing", async () => {
    const expected = { status: 503, code: "SERVICE_UNAVAILABLE", retryable: true };
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await expect(projections.mintRollingQrToken(db, display, c1)).rejects.toMatchObject(expected);
    await expect(projections.mintRollingQrTokensForDeck(db, display, [c1])).rejects.toMatchObject(expected);
    const cause = { event: "request_failed_closed", requestId: "req_test", code: "GUEST_ACCESS_POLICY_MISSING" };
    expect(warn.mock.calls.map(([line]) => JSON.parse(line as string))).toMatchObject([cause, cause]);
    // A seed time of 1 ms keeps the epoch at 1 for the assertions below.
    await bootstrapGuestAccessPolicy(db, new Date(1));
  });

  it("is byte-identical within a bucket and rotates in the next", async () => {
    statements.length = 0;
    const first = await projections.mintRollingQrTokensForDeck(db, display, [c1, c2], 1_797_630_300);
    expect(statements).toHaveLength(1);
    const same = await projections.mintRollingQrTokensForDeck(db, display, [c1, c2], 1_797_631_649);
    const next = await projections.mintRollingQrTokensForDeck(db, display, [c1, c2], 1_797_631_650);

    expect(same.standby).toEqual(first.standby);
    expect(same.byCocktailId).toEqual(first.byCocktailId);
    expect(first).toMatchObject({
      accessEpoch: 1,
      bucketId: 1_331_578,
      issuedAt: "2026-12-18T21:45:00Z",
      expiresAt: "2026-12-18T22:30:00Z",
      serverTime: "2026-12-18T21:45:00Z",
    });
    expect([...first.byCocktailId.keys()]).toEqual([c1, c2]);
    for (const [cid, minted] of [[null, first.standby], ...first.byCocktailId] as const) {
      expect(minted).toMatchObject({ bucketId: first.bucketId, expiresAt: first.expiresAt });
      expect(minted.redeemUrl).toBe(`http://127.0.0.1:3000/enter/qr?t=${minted.token}`);
      expect(verifyRollingQrToken(minted.token, 1, 1_797_630_300)).toEqual({
        valid: true,
        payload: { v: 1, ep: 1, dsid: display.displaySessionId, iat: 1_797_630_300, exp: 1_797_633_000, cid },
      });
    }
    await expect(projections.mintRollingQrToken(db, display, c1, 1_797_630_900)).resolves.toEqual(
      first.byCocktailId.get(c1),
    );

    expect(next.bucketId).toBe(first.bucketId + 1);
    expect(next.standby.token).not.toBe(first.standby.token);
    for (const cid of [c1, c2]) expect(next.byCocktailId.get(cid)!.token).not.toBe(first.byCocktailId.get(cid)!.token);
  });

  it("mints a standby token for an empty deck", async () => {
    const deck = await projections.mintRollingQrTokensForDeck(db, display, []);
    expect(deck.byCocktailId.size).toBe(0);
    expect(verifyRollingQrToken(deck.standby.token, 1).valid).toBe(true);
  });

  it("reads the access epoch on every mint, inside a transaction too", async () => {
    await db.transaction(async (tx) => {
      await tx.update(schema.guestAccessPolicy).set({ accessEpoch: 2 });
      const minted = await projections.mintRollingQrToken(tx, display, null);
      expect(verifyRollingQrToken(minted.token, 2).valid).toBe(true);
    });
    expect((await projections.mintRollingQrTokensForDeck(db, display, [])).accessEpoch).toBe(2);
  });

  it.each([
    context("COHOST_BROWSER", { isCoHost: true }),
    context("GUEST_PASS"),
    context("BAR_GUEST_AUTH_UNLOCKED"),
    context("BAR_GUEST_AUTH_LOCKED"),
    context("API_TOKEN", { apiTokenScope: "admin" }),
    context("ANONYMOUS"),
    context("DISPLAY_SESSION"),
    context("COHOST_BROWSER", { displaySessionId: randomUUID() }),
  ])("refuses $principalType (display $displaySessionId)", async (caller) => {
    const expected = { status: 403, code: "PROMOTION_DISPLAY_REQUIRED" };
    await expect(projections.mintRollingQrToken(db, caller, c1)).rejects.toMatchObject(expected);
    await expect(projections.mintRollingQrTokensForDeck(db, caller, [c1])).rejects.toMatchObject(expected);
  });
});

describe("T7: profile projections and Co-Host check", () => {
  it("returns only the allowlisted fields and never selects verified_email", async () => {
    statements.length = 0;
    const one = await projections.getUserProfilePublic(hostId, db);
    const many = await projections.getUserProfilesPublic([hostId, guestId, hostId, randomUUID()], db);
    const all = await projections.getUserProfilesForExport(db);

    expect(statements).toHaveLength(3);
    for (const statement of statements) expect(statement).not.toContain("verified_email");
    expect(one).toMatchObject({ id: hostId, avatarHash16: "0123456789abcdef", createdAt: "2026-01-02T03:04:05Z" });
    expect([...many.keys()].sort()).toEqual([hostId, guestId]);
    expect(all.map((profile) => profile.id)).toEqual([hostId, guestId, noEmailId]);
    for (const profile of [one!, ...many.values(), ...all]) {
      expect(Object.keys(profile).sort()).toEqual(PUBLIC_KEYS);
    }
    expect(JSON.stringify([one, [...many.values()], all])).not.toMatch(/example\.com|email/i);
  });

  it("handles empty and unknown ids", async () => {
    statements.length = 0;
    await expect(projections.getUserProfilesPublic([], db)).resolves.toEqual(new Map());
    await expect(projections.getUserProfilesPublic(["nope"], db)).resolves.toEqual(new Map());
    await expect(projections.getUserProfilePublic("nope", db)).resolves.toBeNull();
    await expect(projections.isAllowlistedCoHost("nope", db)).resolves.toBe(false);
    expect(statements).toEqual([]);
    await expect(projections.getUserProfilePublic(randomUUID(), db)).resolves.toBeNull();
    await expect(projections.isAllowlistedCoHost(randomUUID(), db)).resolves.toBe(false);
  });

  it("follows the live allowlist", async () => {
    await expect(projections.isAllowlistedCoHost(hostId, db)).resolves.toBe(true);
    await expect(projections.isAllowlistedCoHost(guestId, db)).resolves.toBe(false);
    await expect(projections.isAllowlistedCoHost(noEmailId, db)).resolves.toBe(false);
    useAllowlist("someone-else@example.com");
    await expect(projections.isAllowlistedCoHost(hostId, db)).resolves.toBe(false);
  });
});
