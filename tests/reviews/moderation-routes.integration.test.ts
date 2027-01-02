// VER-005 T15-T21 and T25 against the STR-028 route handlers on PostgreSQL 18.
import { eq, sql } from "drizzle-orm";
import pg from "pg";
import { v7 as uuidv7 } from "uuid";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { PUT as putRoute } from "@/app/api/v1/cocktails/[cocktailId]/reviews/me/route";
import { DELETE as clearRoute } from "@/app/api/v1/moderation/hides/[hideId]/route";
import { GET as hidesRoute } from "@/app/api/v1/moderation/hides/route";
import { GET as queueRoute } from "@/app/api/v1/moderation/reviews/route";
import { GET as guestsRoute } from "@/app/api/v1/moderation/users/route";
import { DELETE as bulkRoute } from "@/app/api/v1/moderation/users/[userId]/reviews/route";
import { POST as hideRoute } from "@/app/api/v1/reviews/[reviewId]/hide/route";
import { DELETE as hardDeleteRoute } from "@/app/api/v1/reviews/[reviewId]/route";
import { POST as unhideRoute } from "@/app/api/v1/reviews/[reviewId]/unhide/route";
import { DELETE as purgeRoute } from "@/app/api/v1/users/[userId]/route";
import { closeDb, getDb } from "@/db";
import * as schema from "@/db/schema";
import { resetEnvForTest } from "@/env";
import { buildOpenApiDocument } from "@/lib/openapi/manifest";
import { bootstrapGuestAccessPolicy } from "@/modules/access/bootstrap";
import { generateApiToken, generateOpaqueToken, sha256Bytes, signGuestPassToken } from "@/modules/access/crypto";
import { getEligibleHighRaterComments } from "@/modules/reviews/projections";
import { createMigratedDb, type EphemeralDb } from "../foundation/helpers/pg-fixtures";

const ORIGIN = "http://127.0.0.1:3000";
const HOST_EMAIL = "cohost@example.com";
const DAY = 86_400_000;
const MISSING = "01941f2a-0000-7000-8000-00000000dead";

let database: EphemeralDb;
const emails = new Set<string>([HOST_EMAIL]);
const tokenIds = new Set<string>();

// ---------------------------------------------------------------------------
// Requests
// ---------------------------------------------------------------------------

type Headers_ = Record<string, string>;
type Route = (request: Request, context: { params: Promise<never> }) => Promise<Response>;

interface Options {
  method?: string;
  params?: Record<string, string>;
  query?: string;
  /** An object is sent as JSON; a string or bytes are sent as is. */
  body?: unknown;
}

/** Every response is checked for the mandatory headers and for leaked PII and token ids. */
async function call(route: unknown, headers: Headers_, options: Options = {}) {
  const { method = "GET", params = {}, query = "", body } = options;
  const raw = typeof body === "string" || body instanceof Uint8Array;
  const request = new Request(`${ORIGIN}/api/v1/moderation${query}`, {
    method,
    headers: { ...(body === undefined || raw ? {} : { "content-type": "application/json" }), ...headers },
    body: body === undefined ? undefined : raw ? (body as BodyInit) : JSON.stringify(body),
  });
  const response = await (route as Route)(request, { params: Promise.resolve(params) as Promise<never> });
  const text = await response.text();
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(response.headers.get("x-robots-tag")).toBe("noindex, nofollow");
  expect(response.headers.get("vary")).toBe("Authorization, Cookie");
  const requestId = response.headers.get("x-request-id");
  expect(requestId).toMatch(/^req_/);
  for (const secret of [...emails, ...tokenIds]) expect(text).not.toContain(secret);
  expect(text).not.toMatch(/googleusercontent|hidden_?by_?api_?token|verified_?email/i);
  if (response.ok && headers.authorization) {
    for (const header of ["x-ratelimit-limit", "x-ratelimit-remaining", "x-ratelimit-reset"]) {
      expect(response.headers.get(header)).not.toBeNull();
    }
  }
  const json = JSON.parse(text);
  if (json.error) expect(json.error.requestId).toBe(requestId);
  return {
    status: response.status,
    cookies: response.headers.getSetCookie(),
    body: json,
    error: json.error,
  };
}

const queue = (headers: Headers_, query = "") => call(queueRoute, headers, { query });
const hides = (headers: Headers_, query = "") => call(hidesRoute, headers, { query });
const guests = (headers: Headers_, query = "") => call(guestsRoute, headers, { query });
const hide = (reviewId: string, headers: Headers_, body?: unknown) =>
  call(hideRoute, headers, { method: "POST", params: { reviewId }, body });
const unhide = (reviewId: string, headers: Headers_) =>
  call(unhideRoute, headers, { method: "POST", params: { reviewId } });
const clear = (hideId: string, headers: Headers_) =>
  call(clearRoute, headers, { method: "DELETE", params: { hideId } });
const hardDelete = (reviewId: string, headers: Headers_) =>
  call(hardDeleteRoute, headers, { method: "DELETE", params: { reviewId } });
const bulk = (userId: string, headers: Headers_, query = "?confirm=true") =>
  call(bulkRoute, headers, { method: "DELETE", params: { userId }, query });
const put = (cocktailId: string, headers: Headers_, body: unknown = { rating: 4 }) =>
  call(putRoute, headers, { method: "PUT", params: { cocktailId }, body });

/** All eight moderation operations against the given ids. */
const everyOperation = (headers: Headers_, id: string) => [
  () => queue(headers),
  () => hides(headers),
  () => guests(headers),
  () => clear(id, headers),
  () => hide(id, headers),
  () => unhide(id, headers),
  () => hardDelete(id, headers),
  () => bulk(id, headers),
];

// ---------------------------------------------------------------------------
// Seeds
// ---------------------------------------------------------------------------

let serial = 0;

async function cocktail(name = `Cocktail ${++serial}`) {
  const id = uuidv7();
  await getDb().insert(schema.cocktails).values({ id, name, preparationSteps: ["Stir"] });
  return id;
}

async function guestPassCookie() {
  const [policy] = await getDb().select().from(schema.guestAccessPolicy);
  const iat = Math.floor(Date.now() / 1000);
  return `hb_guest_pass=${signGuestPassToken({ v: 1, ep: policy!.accessEpoch, iat, exp: iat + 3600, src: "code" })}`;
}

const cookieHeaders = (...cookies: string[]): Headers_ => ({ cookie: cookies.join("; "), origin: ORIGIN });

async function user(email: string, displayName: string, expiresAt = new Date(Date.now() + DAY)) {
  const id = uuidv7();
  emails.add(email);
  await getDb()
    .insert(schema.userProfiles)
    .values({ id, googleSub: `sub-${id}`, displayName, verifiedEmail: email, avatarHash16: "0123456789abcdef" });
  const raw = generateOpaqueToken();
  await getDb()
    .insert(schema.userSessions)
    .values({ id: uuidv7(), userProfileId: id, tokenHash: sha256Bytes(raw), deploymentGen: "1", expiresAt });
  return { id, identity: `hb_identity=${raw}` };
}

/** `BAR_GUEST_AUTH_UNLOCKED` */
async function barGuest(displayName = "Riley Guest") {
  const { id, identity } = await user(`guest${++serial}@example.com`, displayName);
  return { id, identity, headers: cookieHeaders(identity, await guestPassCookie()) };
}

let hostAccount: { id: string; headers: Headers_ };
/** The one allowlisted Co-Host. */
const cohost = () => hostAccount;

async function bearer(scope: "read" | "write" | "admin") {
  const { rawToken, tokenPrefix, tokenHash } = generateApiToken();
  const id = uuidv7();
  await getDb()
    .insert(schema.apiTokens)
    .values({
      id,
      tokenPrefix,
      tokenHash,
      label: `${scope} script`,
      scope,
      deploymentGen: "1",
      createdByDisplayName: "Host",
      expiresAt: new Date(Date.now() + DAY),
    });
  tokenIds.add(id);
  return { id, headers: { authorization: `Bearer ${rawToken}` } as Headers_ };
}

async function display(revoked: boolean) {
  const raw = generateOpaqueToken();
  await getDb()
    .insert(schema.promotionDisplaySessions)
    .values({
      id: uuidv7(),
      tokenHash: sha256Bytes(raw),
      pairedByActorType: "cohost_browser",
      pairedByLabel: "Host",
      revokedAt: revoked ? new Date() : null,
      revokedReason: revoked ? "individual" : null,
    });
  return cookieHeaders(`hb_display=${raw}`);
}

/** A review written through the author route. */
async function review(cocktailId: string, headers: Headers_, body: unknown = { rating: 4, comment: "Nice" }) {
  const result = await put(cocktailId, headers, body);
  expect([200, 201]).toContain(result.status);
  return result.body.review.id as string;
}

const reviewRow = async (id: string) =>
  (await getDb().select().from(schema.reviews).where(eq(schema.reviews.id, id)))[0];
const reviewsBy = (userId: string) =>
  getDb().select().from(schema.reviews).where(eq(schema.reviews.authorUserId, userId));
const hidesBy = (userId: string) =>
  getDb().select().from(schema.reviewHides).where(eq(schema.reviewHides.authorUserId, userId));

/** DOM-005 Invariant 2, over the whole database. */
async function expectInvariant() {
  const { rows } = await getDb().execute(sql`
    SELECT r.id FROM reviews r
       LEFT JOIN review_hides h ON h.cocktail_id = r.cocktail_id AND h.author_user_id = r.author_user_id
      WHERE (r.visibility = 'hidden') <> (h.id IS NOT NULL)`);
  expect(rows).toEqual([]);
}

/** A second PostgreSQL connection, outside the application pool. */
async function secondConnection<T>(work: (client: pg.Client) => Promise<T>): Promise<T> {
  const client = new pg.Client({ connectionString: database.url });
  await client.connect();
  try {
    return await work(client);
  } finally {
    await client.end();
  }
}

/** Resolves once at least `count` backends of this database are blocked on a lock. */
async function lockWaiters(count: number) {
  await vi.waitFor(
    async () => {
      const { rows } = await secondConnection((client) =>
        client.query(
          "SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'",
        ),
      );
      expect(rows.length).toBeGreaterThanOrEqual(count);
    },
    { timeout: 5_000, interval: 20 },
  );
}

/** Holds an advisory lock while `work` runs; `work` commits to release it. */
async function holdingLock<T>(key: string, work: (client: pg.Client) => Promise<T>): Promise<T> {
  return secondConnection(async (client) => {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [key]);
    return work(client);
  });
}

beforeAll(async () => {
  database = await createMigratedDb("ver005_moderation_routes");
  const values = {
    DATABASE_URL: database.url,
    APP_ENV: "test",
    APP_ORIGIN: ORIGIN,
    APP_SIGNING_SECRET: "66".repeat(32),
    GOOGLE_CLIENT_ID: "test-client",
    GOOGLE_CLIENT_SECRET: "test-secret",
    TRUSTED_PROXY_IP_HEADER: "x-forwarded-for",
    COHOST_ALLOWLIST: HOST_EMAIL,
    COHOST_SESSION_GENERATION: "1",
    API_TOKEN_GENERATION: "1",
  };
  for (const [name, value] of Object.entries(values)) vi.stubEnv(name, value);
  resetEnvForTest();
  vi.spyOn(console, "log").mockImplementation(() => {});
  await bootstrapGuestAccessPolicy(getDb());
  const host = await user(HOST_EMAIL, "Casey Host");
  hostAccount = { id: host.id, headers: cookieHeaders(host.identity) };
});

afterAll(async () => {
  await closeDb();
  await database.drop();
  vi.unstubAllEnvs();
  resetEnvForTest();
});

// ---------------------------------------------------------------------------

describe("T15 moderation queue", () => {
  it("filters, sorts, pages and shapes items for a Co-Host and an admin token", async () => {
    const first = await cocktail("Aviation");
    const second = await cocktail("Negroni");
    const alice = await barGuest("Alice");
    const bob = await barGuest("Bob");
    const a1 = await review(first, alice.headers, { rating: 2, comment: "Meh" });
    const b1 = await review(first, bob.headers, { rating: 5 });
    const a2 = await review(second, alice.headers, { rating: 5 });
    expect((await hide(a1, cohost().headers, { reason: "Spam" })).status).toBe(200);
    const admin = await bearer("admin");

    for (const headers of [cohost().headers, admin.headers]) {
      const all = await queue(headers, `?cocktailId=${first.toUpperCase()}&visibility=all&sort=rating`);
      expect(all.status).toBe(200);
      expect(all.body.pagination).toEqual({ limit: 50, offset: 0, total: 2, hasMore: false });
      expect(all.body.items).toEqual([
        {
          id: a1,
          cocktailId: first,
          cocktailName: "Aviation",
          author: {
            userId: alice.id,
            displayName: "Alice",
            avatarUrl: `/api/v1/media/avatars/${alice.id}/0123456789abcdef`,
          },
          rating: 2,
          comment: "Meh",
          visibility: "hidden",
          moderation: { hiddenAt: expect.stringMatching(/Z$/), hiddenByActorType: "cohost", reason: "Spam" },
          createdAt: expect.stringMatching(/Z$/),
          updatedAt: expect.stringMatching(/Z$/),
        },
        expect.objectContaining({ id: b1, visibility: "visible", moderation: null }),
      ]);
      const ids = async (query: string) =>
        (await queue(headers, query)).body.items.map((item: { id: string }) => item.id);
      expect(await ids(`?cocktailId=${first}&visibility=visible`)).toEqual([b1]);
      expect(await ids(`?cocktailId=${first}&visibility=hidden`)).toEqual([a1]);
      expect(await ids(`?authorId=${bob.id}`)).toEqual([b1]);
      expect(await ids(`?authorId=${alice.id}`)).toEqual([a2, a1]);
      expect(await ids(`?authorId=${alice.id}&sort=-rating`)).toEqual([a2, a1]);
      expect(await ids(`?cocktailId=${second}&sort=-rating`)).toEqual([a2]);
      expect(await ids(`?authorId=${alice.id}&sort=createdAt&limit=1&offset=1`)).toEqual([a2]);
    }

    // Equal ratings fall back to id ascending.
    const tied = await cocktail();
    const tiedIds = [
      await review(tied, (await barGuest()).headers, { rating: 3 }),
      await review(tied, (await barGuest()).headers, { rating: 3 }),
      await review(tied, (await barGuest()).headers, { rating: 3 }),
    ].sort();
    const pages = [];
    for (const offset of [0, 1, 2]) {
      pages.push((await queue(cohost().headers, `?cocktailId=${tied}&sort=-rating&limit=1&offset=${offset}`)).body);
    }
    expect(pages.map((page) => page.items[0].id)).toEqual(tiedIds);
    expect(pages.map((page) => page.pagination.hasMore)).toEqual([true, true, false]);
  });

  it("refuses invalid queries with 422 and field issues", async () => {
    const host = cohost().headers;
    for (const [send, query, field] of [
      [queue, "?cocktailId=nope", "cocktailId"],
      [queue, "?authorId=", "authorId"],
      [queue, "?visibility=deleted", "visibility"],
      [queue, "?sort=name", "sort"],
      [queue, "?limit=101", "limit"],
      [queue, "?offset=-1", "offset"],
      [hides, "?cocktailId=nope", "cocktailId"],
      [hides, "?authorUserId=nope", "authorUserId"],
      [hides, "?orphanedOnly=yes", "orphanedOnly"],
      [hides, "?sort=rating", "sort"],
      [hides, "?limit=0", "limit"],
    ] as const) {
      const result = await send(host, query);
      expect([query, result.status, result.error.code]).toEqual([query, 422, "VALIDATION_ERROR"]);
      expect(result.error.details.fields).toEqual([
        { field, code: expect.any(String), message: expect.any(String) },
      ]);
    }
  });

  it("answers malformed path ids with 400 and unknown ones with 404", async () => {
    const host = cohost().headers;
    for (const send of [hide, unhide, clear, hardDelete, bulk]) {
      expect((await send("nope", host)).status).toBe(400);
      expect((await send(MISSING, host)).status).toBe(404);
    }
  });

  it("refuses every non-Co-Host identically on all eight operations, before any lookup", async () => {
    const id = await cocktail();
    const author = await barGuest();
    const reviewId = await review(id, author.headers);
    await hide(reviewId, cohost().headers);
    const stranger = await user(`outsider${++serial}@example.com`, "Outsider");
    const hideId = (await hidesBy(author.id))[0]!.id;
    const callers = {
      author: author.headers,
      guestPass: cookieHeaders(await guestPassCookie()),
      lockedGuest: cookieHeaders(stranger.identity),
    };
    for (const [name, headers] of Object.entries(callers)) {
      for (const target of [reviewId, hideId, author.id, MISSING, "nope"]) {
        for (const operation of everyOperation(headers, target)) {
          const result = await operation();
          expect([name, result.status, result.error.code]).toEqual([name, 403, "FORBIDDEN_COHOST_REQUIRED"]);
        }
      }
    }
    expect(await reviewRow(reviewId)).toBeDefined();
    expect(await hidesBy(author.id)).toHaveLength(1);
  });

  it.each(["read", "write"] as const)("gives a %s token 403 on all eight operations", async (scope) => {
    const token = await bearer(scope);
    for (const operation of everyOperation(token.headers, MISSING)) {
      const result = await operation();
      expect([result.status, result.error.code]).toEqual([403, "API_TOKEN_INSUFFICIENT_SCOPE"]);
      expect(result.error.details).toEqual({ requiredScope: "admin", actualScope: scope });
    }
  });

  it("checks display session health before scope, and reports a stale Co-Host session", async () => {
    for (const [revoked, status, code] of [
      [false, 403, "FORBIDDEN_SCOPE"],
      [true, 401, "DISPLAY_SESSION_REVOKED"],
    ] as const) {
      for (const operation of everyOperation(await display(revoked), MISSING)) {
        const result = await operation();
        expect([result.status, result.error.code]).toEqual([status, code]);
        expect(result.cookies.some((cookie) => cookie.startsWith("hb_display=;"))).toBe(revoked);
      }
    }
    const stale = await user(`stale${++serial}@example.com`, "Stale", new Date(Date.now() - 1000));
    const result = await queue(cookieHeaders(stale.identity));
    expect([result.status, result.error.code]).toEqual([401, "COHOST_SESSION_EXPIRED"]);
    expect((await queue({})).status).toBe(401);
  });
});

describe("T16 soft-hide and reason", () => {
  it("preserves, replaces and clears the reason without touching updatedAt", async () => {
    const author = await barGuest();
    const reviewId = await review(await cocktail(), author.headers);
    const before = (await reviewRow(reviewId))!.updatedAt;
    const host = cohost().headers;
    const reasonAfter = async (body: unknown, headers: Headers_ = host) => {
      const result = await hide(reviewId, headers, body);
      expect(result.status).toBe(200);
      expect(result.body.review.visibility).toBe("hidden");
      expect((await reviewRow(reviewId))!.updatedAt).toEqual(before);
      const rows = await hidesBy(author.id);
      expect(rows).toHaveLength(1);
      expect(rows[0]!.reason).toBe(result.body.review.moderation.reason);
      return result.body.review.moderation.reason;
    };

    expect(await reasonAfter({ reason: "  Spam\r\nli\x07nk  " })).toBe("Spam\nlink");
    expect(await reasonAfter(undefined)).toBe("Spam\nlink");
    expect(await reasonAfter({})).toBe("Spam\nlink");
    expect(await reasonAfter("")).toBe("Spam\nlink");
    expect(await reasonAfter({ reason: "Updated note" })).toBe("Updated note");
    expect(await reasonAfter({ reason: "" })).toBeNull();
    expect(await reasonAfter({ reason: "🍸".repeat(250) })).toBe("🍸".repeat(250));
    expect(await reasonAfter({ reason: null })).toBeNull();
    expect(await reasonAfter({ reason: "Back" })).toBe("Back");
    expect(await reasonAfter({ reason: " \n " })).toBeNull();
  });

  it("validates the optional body before writing anything", async () => {
    const author = await barGuest();
    const reviewId = await review(await cocktail(), author.headers);
    const host = cohost().headers;
    const json = { ...host, "content-type": "application/json" };
    for (const [headers, body, status, code] of [
      [host, { reason: "x".repeat(251) }, 422, "VALIDATION_ERROR"],
      [host, { reason: 7 }, 422, "VALIDATION_ERROR"],
      [host, { reason: ["x"] }, 422, "VALIDATION_ERROR"],
      [host, { reason: false }, 422, "VALIDATION_ERROR"],
      [host, { reason: "x", extra: 1 }, 422, "VALIDATION_ERROR"],
      [host, { reasons: "x" }, 422, "VALIDATION_ERROR"],
      [{ ...host, "content-type": "text/plain" }, "{}", 415, "UNSUPPORTED_MEDIA_TYPE"],
      [host, new TextEncoder().encode("{}"), 415, "UNSUPPORTED_MEDIA_TYPE"],
      [json, "{", 400, "BAD_REQUEST"],
      [json, "  ", 400, "BAD_REQUEST"],
      [json, "null", 400, "BAD_REQUEST"],
      [json, "[]", 400, "BAD_REQUEST"],
      [json, "3", 400, "BAD_REQUEST"],
      [json, new Uint8Array([0x7b, 0xff, 0x7d]), 400, "BAD_REQUEST"],
      [json, "x".repeat(262_145), 413, "PAYLOAD_TOO_LARGE"],
    ] as const) {
      const result = await hide(reviewId, headers, body);
      expect([result.status, result.error.code]).toEqual([status, code]);
    }
    expect(await hidesBy(author.id)).toHaveLength(0);
    expect((await reviewRow(reviewId))!.visibility).toBe("visible");
  });

  it("records the actor of the latest hide", async () => {
    const author = await barGuest();
    const reviewId = await review(await cocktail(), author.headers);
    const admin = await bearer("admin");
    const byToken = await hide(reviewId, admin.headers, { reason: "Bot" });
    expect(byToken.body.review.moderation.hiddenByActorType).toBe("api_token");
    expect(await hidesBy(author.id)).toMatchObject([
      { hiddenByActorType: "api_token", hiddenByApiTokenId: admin.id, hiddenByUserId: null },
    ]);
    const byHost = await hide(reviewId, cohost().headers);
    expect(byHost.body.review.moderation).toMatchObject({ hiddenByActorType: "cohost", reason: "Bot" });
    expect(await hidesBy(author.id)).toMatchObject([
      { hiddenByActorType: "cohost", hiddenByApiTokenId: null, hiddenByUserId: cohost().id },
    ]);
  });
});

describe("T17 un-hide", () => {
  it("is idempotent and returns the review to the aggregate and high raters", async () => {
    const id = await cocktail();
    const author = await barGuest();
    const reviewId = await review(id, author.headers, { rating: 4.5, comment: "Lovely" });
    const before = (await reviewRow(reviewId))!.updatedAt;
    const hidden = await hide(reviewId, cohost().headers);
    expect(hidden.body.aggregate).toEqual({ averageRating: null, reviewCount: 0 });
    expect((await getEligibleHighRaterComments([id])).get(id)).toEqual([]);

    for (let attempt = 0; attempt < 2; attempt++) {
      const result = await unhide(reviewId, cohost().headers);
      expect(result.status).toBe(200);
      expect(result.body).toMatchObject({
        review: { id: reviewId, visibility: "visible", moderation: null },
        aggregate: { averageRating: 4.5, reviewCount: 1 },
      });
    }
    expect((await reviewRow(reviewId))!.updatedAt).toEqual(before);
    expect(await hidesBy(author.id)).toHaveLength(0);
    expect((await getEligibleHighRaterComments([id])).get(id)).toMatchObject([{ reviewId }]);
  });
});

describe("T18 retained hides", () => {
  it("lists tombstones and clears them one cocktail at a time", async () => {
    const first = await cocktail("Gimlet");
    const second = await cocktail("Sidecar");
    const author = await barGuest("Jordan");
    const gone = await review(first, author.headers);
    const kept = await review(second, author.headers);
    await hide(gone, cohost().headers, { reason: "Old" });
    await hide(kept, cohost().headers);
    // What the author's self-delete leaves behind.
    await getDb().delete(schema.reviews).where(eq(schema.reviews.id, gone));
    const host = cohost().headers;

    const orphaned = await hides(host, `?orphanedOnly=true&authorUserId=${author.id}`);
    expect(orphaned.body.pagination.total).toBe(1);
    expect(orphaned.body.items).toEqual([
      {
        id: expect.any(String),
        cocktailId: first,
        cocktailName: "Gimlet",
        authorUserId: author.id,
        authorDisplayName: "Jordan",
        hasActiveReview: false,
        reviewId: null,
        hiddenAt: expect.stringMatching(/Z$/),
        hiddenByActorType: "cohost",
        reason: "Old",
      },
    ]);
    const newest = await hides(host, `?authorUserId=${author.id}&orphanedOnly=false`);
    expect(newest.body.items.map((item: { cocktailId: string }) => item.cocktailId)).toEqual([second, first]);
    expect(newest.body.items[0]).toMatchObject({ hasActiveReview: true, reviewId: kept, reason: null });
    const oldest = await hides(host, `?authorUserId=${author.id}&sort=hiddenAt&limit=1`);
    expect(oldest.body).toMatchObject({ items: [{ cocktailId: first }], pagination: { total: 2, hasMore: true } });
    expect((await hides(host, `?cocktailId=${second}`)).body.pagination.total).toBe(1);

    const [hideGone, hideKept] = [oldest.body.items[0].id, newest.body.items[0].id] as [string, string];
    const cleared = await clear(hideGone, host);
    expect([cleared.status, cleared.body]).toEqual([
      200,
      { clearedHideId: hideGone, cocktailId: first, authorUserId: author.id, restoredReviewVisibility: false },
    ]);
    expect((await put(first, author.headers)).body.review.visibility).toBe("visible");

    const before = (await reviewRow(kept))!.updatedAt;
    const restored = await clear(hideKept.toUpperCase(), host);
    expect(restored.body).toMatchObject({ clearedHideId: hideKept, restoredReviewVisibility: true });
    expect(await reviewRow(kept)).toMatchObject({ visibility: "visible", updatedAt: before });
    expect((await clear(hideKept, host)).status).toBe(404);
    await expectInvariant();
  });
});

describe("T19 hard delete", () => {
  it("removes review and hide, then lets the author start clean", async () => {
    const id = await cocktail();
    const author = await barGuest();
    const reviewId = await review(id, author.headers);
    await hide(reviewId, cohost().headers);
    const guestPass = cookieHeaders(await guestPassCookie());

    const refusals = [];
    for (const headers of [author.headers, guestPass]) {
      for (const target of [reviewId, MISSING]) {
        const { status, error } = await hardDelete(target, headers);
        refusals.push({ status, code: error.code, message: error.message, details: error.details });
      }
    }
    expect(refusals).toEqual(Array(4).fill(refusals[0]));
    expect(refusals[0]).toMatchObject({ status: 403, code: "FORBIDDEN_COHOST_REQUIRED" });

    const first = await hardDelete(reviewId, cohost().headers);
    expect([first.status, first.body]).toEqual([
      200,
      {
        deleted: true,
        reviewId,
        cocktailId: id,
        clearedRetainedHide: true,
        aggregate: { averageRating: null, reviewCount: 0 },
      },
    ]);
    expect(await hidesBy(author.id)).toHaveLength(0);
    expect((await hardDelete(reviewId, cohost().headers)).status).toBe(404);
    expect((await put(id, author.headers)).body.review.visibility).toBe("visible");
  });

  it("reports no cleared hide for a visible review", async () => {
    const reviewId = await review(await cocktail(), (await barGuest()).headers);
    const result = await hardDelete(reviewId, (await bearer("admin")).headers);
    expect(result.body).toMatchObject({ deleted: true, clearedRetainedHide: false });
  });
});

describe("concurrent removal and foreign key races", () => {
  it("answers 404 to every single-pair writer whose target goes while it waits", async () => {
    const host = cohost().headers;
    const writers = [
      (ids: { reviewId: string }) => hide(ids.reviewId, host),
      (ids: { reviewId: string }) => unhide(ids.reviewId, host),
      (ids: { reviewId: string }) => hardDelete(ids.reviewId, host),
      (ids: { hideId: string }) => clear(ids.hideId, host),
    ];
    for (const writer of writers) {
      const id = await cocktail();
      const author = await barGuest();
      const reviewId = await review(id, author.headers);
      await hide(reviewId, host);
      const hideId = (await hidesBy(author.id))[0]!.id;
      await holdingLock(`${id}:${author.id}`, async (client) => {
        const pending = writer({ reviewId, hideId });
        await lockWaiters(1);
        await client.query("DELETE FROM reviews WHERE id = $1", [reviewId]);
        await client.query("DELETE FROM review_hides WHERE id = $1", [hideId]);
        await client.query("COMMIT");
        expect((await pending).status).toBe(404);
      });
      expect(await hidesBy(author.id)).toHaveLength(0);
    }
  });

  it("maps a cocktail deleted under the hide upsert to 404", async () => {
    const id = await cocktail();
    const author = await barGuest();
    const reviewId = await review(id, author.headers);
    await secondConnection(async (client) => {
      await client.query("BEGIN");
      await client.query("DELETE FROM cocktails WHERE id = $1", [id]);
      const pending = hide(reviewId, cohost().headers);
      await lockWaiters(1);
      await client.query("COMMIT");
      const result = await pending;
      expect([result.status, result.error.code]).toEqual([404, "NOT_FOUND"]);
    });
    expect(await hidesBy(author.id)).toHaveLength(0);
  });

  it.each(["cohost", "api_token"] as const)("answers 401 when the %s moderator is purged mid-flight", async (actor) => {
    const id = await cocktail();
    const author = await barGuest();
    const reviewId = await review(id, author.headers);
    const token = await bearer("admin");
    const headers = actor === "cohost" ? cohost().headers : token.headers;
    // A second Co-Host session is not needed: the purged profile is put back below.
    const [profile] = await getDb().select().from(schema.userProfiles).where(eq(schema.userProfiles.id, cohost().id));
    const sessions = await getDb()
      .select()
      .from(schema.userSessions)
      .where(eq(schema.userSessions.userProfileId, cohost().id));

    await holdingLock(`${id}:${author.id}`, async (client) => {
      const pending = hide(reviewId, headers);
      await lockWaiters(1);
      if (actor === "cohost") {
        await client.query("DELETE FROM review_hides WHERE hidden_by_user_id = $1", [cohost().id]);
        await client.query(
          `UPDATE reviews r SET visibility = 'visible' WHERE NOT EXISTS
             (SELECT 1 FROM review_hides h WHERE h.cocktail_id = r.cocktail_id AND h.author_user_id = r.author_user_id)`,
        );
        await client.query("DELETE FROM user_sessions WHERE user_profile_id = $1", [cohost().id]);
        await client.query("DELETE FROM reviews WHERE author_user_id = $1", [cohost().id]);
        await client.query("DELETE FROM user_profiles WHERE id = $1", [cohost().id]);
      } else {
        await client.query("DELETE FROM api_tokens WHERE id = $1", [token.id]);
      }
      await client.query("COMMIT");
      const result = await pending;
      expect([result.status, result.error.code]).toEqual([
        401,
        actor === "cohost" ? "COHOST_SESSION_EXPIRED" : "API_TOKEN_INVALID",
      ]);
    });
    expect(await hidesBy(author.id)).toHaveLength(0);
    expect((await reviewRow(reviewId))!.visibility).toBe("visible");

    if (actor === "cohost") {
      await getDb().insert(schema.userProfiles).values(profile!);
      await getDb().insert(schema.userSessions).values(sessions);
    }
  });
});

describe("T20 two-step guest removal", () => {
  it("removes reviews and hides, then purges the profile", async () => {
    const guest = await barGuest();
    const [c1, c2, c3] = [await cocktail(), await cocktail(), await cocktail()];
    const hidden = await review(c1, guest.headers);
    await review(c2, guest.headers);
    const orphan = await review(c3, guest.headers);
    await hide(hidden, cohost().headers);
    await hide(orphan, cohost().headers);
    await getDb().delete(schema.reviews).where(eq(schema.reviews.id, orphan));
    const hostReview = await review(c1, cohost().headers);
    const host = cohost().headers;

    for (const query of ["", "?confirm=false", "?confirm=TRUE", "?confirm=1"]) {
      const refused = await bulk(guest.id, host, query);
      expect([refused.status, refused.error.code]).toEqual([409, "CONFIRMATION_REQUIRED"]);
      expect(refused.error.details).toEqual({
        requiredField: "confirm",
        impact: "permanently_deletes_all_user_reviews_and_retained_hides",
      });
    }
    expect((await bulk(MISSING, host)).status).toBe(404);

    const first = await bulk(guest.id, host);
    expect([first.status, first.body]).toEqual([
      200,
      { userId: guest.id, deletedReviews: 2, deletedHides: 2, profilePurgeEligible: true },
    ]);
    const again = await bulk(guest.id.toUpperCase(), (await bearer("admin")).headers);
    expect(again.body).toEqual({ userId: guest.id, deletedReviews: 0, deletedHides: 0, profilePurgeEligible: true });
    const profiles = () => getDb().select().from(schema.userProfiles).where(eq(schema.userProfiles.id, guest.id));
    expect(await profiles()).toHaveLength(1);
    expect(
      await getDb().select().from(schema.userSessions).where(eq(schema.userSessions.userProfileId, guest.id)),
    ).toHaveLength(1);
    expect(await reviewRow(hostReview)).toBeDefined();

    const purged = await call(purgeRoute, host, { method: "DELETE", params: { userId: guest.id }, query: "?confirm=true" });
    expect([purged.status, purged.body]).toEqual([
      200,
      expect.objectContaining({ purged: true, avatarCleanupEnqueued: true }),
    ]);
    expect(await profiles()).toHaveLength(0);
    expect((await bulk(guest.id, host)).status).toBe(404);

    const self = await bulk(cohost().id, host);
    expect(self.body).toMatchObject({ deletedReviews: 1, deletedHides: 0, profilePurgeEligible: false });
  });
});

describe("T25 bulk purge against concurrent writers", () => {
  /** U1 has a retained hide on C1, a visible Review on C2 and nothing on C3. */
  async function scene() {
    const guest = await barGuest();
    const [c1, c2, c3] = [await cocktail(), await cocktail(), await cocktail()];
    await hide(await review(c1, guest.headers), cohost().headers);
    const reviewC2 = await review(c2, guest.headers);
    return { guest, c1, c2, c3, reviewC2 };
  }

  type Scene = Awaited<ReturnType<typeof scene>>;

  const writers = {
    putRetained: (s: Scene) => put(s.c1, s.guest.headers, { rating: 5 }),
    putNewPair: (s: Scene) => put(s.c3, s.guest.headers, { rating: 5 }),
    hide: (s: Scene) => hide(s.reviewC2, cohost().headers),
  };

  async function expectOutcome(s: Scene) {
    await expectInvariant();
    const rows = await reviewsBy(s.guest.id);
    const tombstones = await hidesBy(s.guest.id);
    return { rows, tombstones };
  }

  it("stays consistent over repeated unordered races", async () => {
    for (let round = 0; round < 12; round++) {
      const s = await scene();
      const purge = () => bulk(s.guest.id, cohost().headers);
      const operations = [() => writers.putRetained(s), () => writers.putNewPair(s), () => writers.hide(s)];
      operations.splice(round % 4, 0, purge);
      const results = await Promise.all(operations.map((operation) => operation()));
      for (const result of results) expect([200, 201, 404]).toContain(result.status);
      const { rows, tombstones } = await expectOutcome(s);
      // Whatever outlived the purge came after it, so it has no tombstone to inherit.
      expect(tombstones).toEqual([]);
      expect(rows.every((row) => row.visibility === "visible")).toBe(true);
    }
  });

  it.each(Object.keys(writers) as (keyof typeof writers)[])("lets %s commit before the purge", async (name) => {
    const s = await scene();
    // The writer takes the shared author lock, then stalls on its pair lock.
    const cocktailId = { putRetained: s.c1, putNewPair: s.c3, hide: s.c2 }[name];
    await holdingLock(`${cocktailId}:${s.guest.id}`, async (client) => {
      const writing = writers[name](s);
      await lockWaiters(1);
      const purging = bulk(s.guest.id, cohost().headers);
      await lockWaiters(2);
      await client.query("COMMIT");
      expect([200, 201]).toContain((await writing).status);
      expect((await purging).status).toBe(200);
    });
    expect(await expectOutcome(s)).toEqual({ rows: [], tombstones: [] });
  });

  it.each([
    ["putRetained", 201],
    ["putNewPair", 201],
    ["hide", 404],
  ] as const)("lets the purge commit before %s", async (name, status) => {
    const s = await scene();
    // A locked review row stalls the purge after it holds the exclusive author lock.
    await secondConnection(async (client) => {
      await client.query("BEGIN");
      await client.query("SELECT 1 FROM reviews WHERE id = $1 FOR UPDATE", [s.reviewC2]);
      const purging = bulk(s.guest.id, cohost().headers);
      await lockWaiters(1);
      const writing = writers[name](s);
      await lockWaiters(2);
      await client.query("COMMIT");
      expect((await purging).status).toBe(200);
      expect((await writing).status).toBe(status);
    });
    const { rows, tombstones } = await expectOutcome(s);
    expect(tombstones).toEqual([]);
    expect(rows.map((row) => row.visibility)).toEqual(status === 201 ? ["visible"] : []);
  });
});

describe("T21 CSRF and OpenAPI", () => {
  it.each([{ origin: "https://evil.example" }, {}])("refuses cookie mutations with origin %j", async (origin) => {
    const author = await barGuest();
    const reviewId = await review(await cocktail(), author.headers);
    await hide(reviewId, cohost().headers);
    const hideId = (await hidesBy(author.id))[0]!.id;
    const forged: Headers_ = { cookie: cohost().headers.cookie!, ...(origin as Headers_) };
    for (const send of [
      () => hide(reviewId, forged, { reason: "x" }),
      () => unhide(reviewId, forged),
      () => hardDelete(reviewId, forged),
      () => clear(hideId, forged),
      () => bulk(author.id, forged),
    ]) {
      const result = await send();
      expect([result.status, result.error.code]).toEqual([400, "BAD_REQUEST"]);
      expect(result.error.details).toEqual({ reason: "csrf_origin_mismatch" });
    }
    expect((await reviewRow(reviewId))!.visibility).toBe("hidden");
    expect(await hidesBy(author.id)).toHaveLength(1);
  });

  it("publishes all ten CTR-005 operations", () => {
    const { paths } = buildOpenApiDocument();
    const operation = (path: string, method: "get" | "put" | "post" | "delete") => paths![path]![method]!;
    const authoring = [
      operation("/api/v1/cocktails/{cocktailId}/reviews", "get"),
      operation("/api/v1/cocktails/{cocktailId}/reviews/me", "put"),
      operation("/api/v1/cocktails/{cocktailId}/reviews/me", "delete"),
    ];
    expect(authoring.slice(1).every((op) => op.description!.includes("Hard Ban 3"))).toBe(true);
    const moderation = [
      operation("/api/v1/moderation/reviews", "get"),
      operation("/api/v1/moderation/hides", "get"),
      operation("/api/v1/moderation/hides/{hideId}", "delete"),
      operation("/api/v1/reviews/{reviewId}/hide", "post"),
      operation("/api/v1/reviews/{reviewId}/unhide", "post"),
      operation("/api/v1/reviews/{reviewId}", "delete"),
      operation("/api/v1/moderation/users", "get"),
      operation("/api/v1/moderation/users/{userId}/reviews", "delete"),
    ];
    for (const op of moderation) {
      expect(op.description).toContain("admin scope");
      expect(op.security).toEqual([{ CoHostCookie: [] }, { BearerAuth: [] }]);
      expect(Object.keys(op.responses!)).toEqual(expect.arrayContaining(["200", "401", "403", "429"]));
    }
  });
});

describe("guest profile listing (#101)", () => {
  interface Item {
    userId: string;
    displayName: string;
    profilePurgeEligible: boolean;
  }
  const everyGuest = async (headers: Headers_) => {
    const items: Item[] = [];
    for (let offset = 0; ; offset += 100) {
      const result = await guests(headers, `?limit=100&offset=${offset}`);
      expect(result.status).toBe(200);
      items.push(...result.body.items);
      if (!result.body.pagination.hasMore) return items;
    }
  };
  const find = async (userId: string) => (await everyGuest(cohost().headers)).find((item) => item.userId === userId);

  it("lists only non-Co-Hosts, without PII, to a Co-Host and an admin token", async () => {
    const guest = await barGuest("Morgan Listed");
    // The stored address differs from the allowlist in case only.
    const shouting = await user(HOST_EMAIL.toUpperCase(), "Shouting Host");
    for (const headers of [cohost().headers, (await bearer("admin")).headers]) {
      const items = await everyGuest(headers);
      const ids = items.map((item) => item.userId);
      expect(ids).toContain(guest.id);
      expect(ids).not.toContain(cohost().id);
      expect(ids).not.toContain(shouting.id);
      expect(items.find((item) => item.userId === guest.id)).toEqual({
        userId: guest.id,
        displayName: "Morgan Listed",
        avatarUrl: `/api/v1/media/avatars/${guest.id}/0123456789abcdef`,
        reviewCount: 0,
        hideCount: 0,
        profilePurgeEligible: true,
        createdAt: expect.stringMatching(/Z$/),
        updatedAt: expect.stringMatching(/Z$/),
      });
      expect(JSON.stringify(items)).not.toMatch(/google_?sub|verified_?email|sub-|@/i);
    }
    await getDb().delete(schema.userProfiles).where(eq(schema.userProfiles.id, shouting.id));
  });

  it("follows the purge rules through both removal steps", async () => {
    const author = await barGuest("Taylor");
    const host = cohost().headers;
    const shown = await review(await cocktail(), author.headers);
    const hidden = await review(await cocktail(), author.headers);
    await hide(hidden, host);
    expect(await find(author.id)).toMatchObject({ reviewCount: 2, hideCount: 1, profilePurgeEligible: false });

    // A tombstone alone still blocks the purge.
    await getDb().delete(schema.reviews).where(eq(schema.reviews.id, hidden));
    await hardDelete(shown, host);
    expect(await find(author.id)).toMatchObject({ reviewCount: 0, hideCount: 1, profilePurgeEligible: false });

    expect((await bulk(author.id, host)).status).toBe(200);
    expect(await find(author.id)).toMatchObject({ reviewCount: 0, hideCount: 0, profilePurgeEligible: true });

    const purged = await call(purgeRoute, host, {
      method: "DELETE",
      params: { userId: author.id },
      query: "?confirm=true",
    });
    expect(purged.status).toBe(200);
    expect(await find(author.id)).toBeUndefined();
  });

  it("orders eligible first then by name and id, and pages strictly", async () => {
    const blocked = await barGuest("AAA Blocked");
    await review(await cocktail(), blocked.headers);
    const twins = [await barGuest("BBB Twin"), await barGuest("BBB Twin")].map((guest) => guest.id).sort();
    const host = cohost().headers;

    const all = await everyGuest(host);
    const ids = all.map((item) => item.userId);
    expect(ids.indexOf(twins[1]!)).toBe(ids.indexOf(twins[0]!) + 1);
    const eligible = all.map((item) => item.profilePurgeEligible);
    expect(eligible).toEqual([...eligible].sort((a, b) => Number(b) - Number(a)));
    expect(ids.indexOf(blocked.id)).toBeGreaterThan(ids.indexOf(twins[1]!));

    const first = await guests(host, "?limit=1");
    expect(first.body.pagination).toEqual({ limit: 1, offset: 0, total: all.length, hasMore: true });
    expect((await guests(host, "?limit=1&offset=1")).body.items[0].userId).toBe(ids[1]);
    for (const query of ["?limit=0", "?limit=101", "?offset=-1"]) {
      const result = await guests(host, query);
      expect([result.status, result.error.code]).toEqual([422, "VALIDATION_ERROR"]);
    }
  });
});
