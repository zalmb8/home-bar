// VER-005 T8-T14 against the STR-027 route handlers on PostgreSQL 18.
import { and, eq } from "drizzle-orm";
import pg from "pg";
import { v7 as uuidv7 } from "uuid";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { DELETE as cocktailDeleteRoute } from "@/app/api/v1/cocktails/[cocktailId]/route";
import { DELETE as deleteRoute, PUT as putRoute } from "@/app/api/v1/cocktails/[cocktailId]/reviews/me/route";
import { GET as listRoute } from "@/app/api/v1/cocktails/[cocktailId]/reviews/route";
import { POST as hideRoute } from "@/app/api/v1/reviews/[reviewId]/hide/route";
import { closeDb, getDb } from "@/db";
import * as schema from "@/db/schema";
import { resetEnvForTest } from "@/env";
import { buildOpenApiDocument } from "@/lib/openapi/manifest";
import { bootstrapGuestAccessPolicy } from "@/modules/access/bootstrap";
import { generateApiToken, generateOpaqueToken, sha256Bytes, signGuestPassToken } from "@/modules/access/crypto";
import { resetRateLimitStateForTest } from "@/modules/access/rate-limit";
import { getEligibleHighRaterComments } from "@/modules/reviews/projections";
import { createMigratedDb, type EphemeralDb } from "../foundation/helpers/pg-fixtures";

const ORIGIN = "http://127.0.0.1:3000";
const HOST_EMAIL = "cohost@example.com";
const DAY = 86_400_000;
const MISSING = "01941f2a-0000-7000-8000-00000000dead";

let database: EphemeralDb;
const emails = new Set<string>([HOST_EMAIL]);

// ---------------------------------------------------------------------------
// Requests
// ---------------------------------------------------------------------------

type Headers_ = Record<string, string>;
type Route = (request: Request, context: { params: Promise<{ cocktailId: string }> }) => Promise<Response>;

interface Options {
  headers?: Headers_;
  query?: string;
  /** An object is sent as JSON; a string is sent as is. */
  body?: unknown;
}

/** Every response is checked for the mandatory headers and for leaked PII. */
async function call(route: Route, method: string, cocktailId: string, options: Options = {}) {
  const { headers = {}, query = "", body } = options;
  const request = new Request(`${ORIGIN}/api/v1/cocktails/${cocktailId}/reviews${query}`, {
    method,
    headers: { ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers },
    body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
  });
  const response = await route(request, { params: Promise.resolve({ cocktailId }) });
  const text = await response.text();
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(response.headers.get("x-robots-tag")).toBe("noindex, nofollow");
  expect(response.headers.get("vary")).toBe("Authorization, Cookie");
  const requestId = response.headers.get("x-request-id");
  expect(requestId).toMatch(/^req_/);
  for (const email of emails) expect(text).not.toContain(email);
  expect(text).not.toMatch(/googleusercontent|hidden_?by_?api_?token/i);
  const json = JSON.parse(text);
  if (json.error) expect(json.error.requestId).toBe(requestId);
  return {
    status: response.status,
    headers: response.headers,
    cookies: response.headers.getSetCookie(),
    body: json,
    error: json.error,
  };
}

const list = (cocktailId: string, headers: Headers_, query = "") =>
  call(listRoute, "GET", cocktailId, { headers, query });
const put = (cocktailId: string, headers: Headers_, body: unknown = { rating: 4 }) =>
  call(putRoute, "PUT", cocktailId, { headers, body });
const remove = (cocktailId: string, headers: Headers_) => call(deleteRoute, "DELETE", cocktailId, { headers });

// ---------------------------------------------------------------------------
// Seeds
// ---------------------------------------------------------------------------

let serial = 0;

async function cocktail() {
  const id = uuidv7();
  await getDb()
    .insert(schema.cocktails)
    .values({ id, name: `Cocktail ${++serial}`, preparationSteps: ["Stir"] });
  return id;
}

/** A recipe whose only required ingredient is out of stock. */
async function unmakeableCocktail() {
  const cocktailId = await cocktail();
  const ingredientId = uuidv7();
  await getDb()
    .insert(schema.canonicalIngredients)
    .values({ id: ingredientId, name: `Ingredient ${++serial}`, category: "spirit", directInStock: false });
  await getDb()
    .insert(schema.recipeItems)
    .values({ id: uuidv7(), cocktailId, ingredientId, quantity: "1", unit: "oz", displayOrder: 0 });
  return cocktailId;
}

const accessEpoch = async () => (await getDb().select().from(schema.guestAccessPolicy))[0]!.accessEpoch;

async function guestPassCookie(options: { expired?: boolean; epochOffset?: number } = {}) {
  const iat = Math.floor(Date.now() / 1000) - (options.expired ? 7200 : 0);
  const ep = (await accessEpoch()) + (options.epochOffset ?? 0);
  return `hb_guest_pass=${signGuestPassToken({ v: 1, ep, iat, exp: iat + 3600, src: "code" })}`;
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
async function barGuest() {
  const { id, identity } = await user(`guest${++serial}@example.com`, "Riley Guest");
  return { id, identity, headers: cookieHeaders(identity, await guestPassCookie()) };
}

async function bearer(scope: "read" | "write" | "admin"): Promise<Headers_> {
  const { rawToken, tokenPrefix, tokenHash } = generateApiToken();
  await getDb()
    .insert(schema.apiTokens)
    .values({
      id: uuidv7(),
      tokenPrefix,
      tokenHash,
      label: `${scope} script`,
      scope,
      deploymentGen: "1",
      createdByDisplayName: "Host",
      expiresAt: new Date(Date.now() + DAY),
    });
  return { authorization: `Bearer ${rawToken}` };
}

async function display(revoked = false) {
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

/** Readies the real STR-028 soft-hide by an admin API Token; calling the result sends it. */
async function prepareModeratorHide(cocktailId: string, authorUserId: string) {
  const [review] = await getDb()
    .select({ id: schema.reviews.id })
    .from(schema.reviews)
    .where(and(eq(schema.reviews.cocktailId, cocktailId), eq(schema.reviews.authorUserId, authorUserId)));
  const request = new Request(`${ORIGIN}/api/v1/reviews/${review!.id}/hide`, {
    method: "POST",
    headers: { ...(await bearer("admin")), "content-type": "application/json" },
    body: JSON.stringify({ reason: "Private note" }),
  });
  return async () => {
    const response = await hideRoute(request, { params: Promise.resolve({ reviewId: review!.id }) });
    expect(response.status).toBe(200);
  };
}

const reviewRows = (cocktailId: string) =>
  getDb().select().from(schema.reviews).where(eq(schema.reviews.cocktailId, cocktailId));
const hideRows = (cocktailId: string) =>
  getDb().select().from(schema.reviewHides).where(eq(schema.reviewHides.cocktailId, cocktailId));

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

beforeAll(async () => {
  database = await createMigratedDb("ver005_review_routes");
  const values = {
    DATABASE_URL: database.url,
    APP_ENV: "test",
    APP_ORIGIN: ORIGIN,
    APP_SIGNING_SECRET: "55".repeat(32),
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
});

afterAll(async () => {
  await closeDb();
  await database.drop();
  vi.unstubAllEnvs();
  resetEnvForTest();
});

// ---------------------------------------------------------------------------

describe("T8 upsert", () => {
  it("creates with 201, updates in place with 200, and accepts an un-Makeable cocktail", async () => {
    const id = await cocktail();
    const guest = await barGuest();
    const first = await put(id, guest.headers, { rating: 4.5, comment: "  Bold\r\n\x07finish  " });
    expect(first.status).toBe(201);
    expect(first.body).toEqual({
      review: {
        id: expect.any(String),
        cocktailId: id,
        author: {
          userId: guest.id,
          displayName: "Riley Guest",
          avatarUrl: `/api/v1/media/avatars/${guest.id}/0123456789abcdef`,
        },
        rating: 4.5,
        comment: "Bold\nfinish",
        visibility: "visible",
        createdAt: expect.stringMatching(/Z$/),
        updatedAt: expect.stringMatching(/Z$/),
      },
      aggregate: { averageRating: 4.5, reviewCount: 1 },
    });
    const [stored] = await reviewRows(id);

    const second = await put(id, guest.headers, { rating: 5, comment: "   " });
    expect(second.status).toBe(200);
    expect(second.body.review).toMatchObject({
      id: first.body.review.id,
      createdAt: first.body.review.createdAt,
      rating: 5,
      comment: null,
    });
    expect(second.body.aggregate).toEqual({ averageRating: 5, reviewCount: 1 });
    const [updated] = await reviewRows(id);
    expect(updated!.createdAt).toEqual(stored!.createdAt);
    expect(updated!.updatedAt.getTime()).toBeGreaterThanOrEqual(stored!.updatedAt.getTime());

    const other = await put(await unmakeableCocktail(), guest.headers);
    expect(other.status).toBe(201);
    expect(other.body.aggregate).toEqual({ averageRating: 4, reviewCount: 1 });
  });

  it("lists visible reviews with the viewer's own, for a Co-Host as well", async () => {
    const id = await cocktail();
    const guest = await barGuest();
    const host = await user(HOST_EMAIL, "Casey Host");
    const hostHeaders = cookieHeaders(host.identity);
    expect((await put(id, guest.headers, { rating: 3 })).status).toBe(201);
    expect((await put(id, hostHeaders, { rating: 5 })).status).toBe(201);

    const mine = await list(id, guest.headers, "?sort=rating&limit=1");
    expect(mine.status).toBe(200);
    expect(mine.body).toMatchObject({
      cocktailId: id,
      aggregate: { averageRating: 4, reviewCount: 2 },
      viewerReview: { rating: 3, visibility: "visible" },
      items: [{ rating: 3 }],
      pagination: { limit: 1, offset: 0, total: 2, hasMore: true },
    });
    expect((await list(id, hostHeaders)).body.viewerReview).toMatchObject({ rating: 5 });
    const anonymous = await list(id, cookieHeaders(await guestPassCookie()));
    expect(anonymous.body.viewerReview).toBeNull();
    expect(anonymous.body.items).toHaveLength(2);
  });

  it("treats an uppercase cocktail id as the same cocktail", async () => {
    const id = await cocktail();
    const guest = await barGuest();
    expect((await put(id.toUpperCase(), guest.headers)).body.review.cocktailId).toBe(id);
    expect((await put(id, guest.headers)).status).toBe(200);
    expect((await list(id.toUpperCase(), guest.headers)).body).toMatchObject({
      cocktailId: id,
      viewerReview: { rating: 4 },
    });
    expect((await remove(id.toUpperCase(), guest.headers)).body.cocktailId).toBe(id);
  });
});

describe("T9 validation", () => {
  it.each([0.5, 3.3, 5.5, "4.5", null, undefined])("refuses rating %j without writing", async (rating) => {
    const id = await cocktail();
    const result = await put(id, (await barGuest()).headers, { rating });
    expect(result.status).toBe(422);
    expect(result.error.details.fields).toMatchObject([{ field: "rating" }]);
    expect(await reviewRows(id)).toHaveLength(0);
  });

  it.each([7, true, {}, ["a"]])("refuses comment %j", async (comment) => {
    const result = await put(await cocktail(), (await barGuest()).headers, { rating: 4, comment });
    expect(result.status).toBe(422);
    expect(result.error.details.fields).toMatchObject([{ field: "comment" }]);
  });

  it("applies the 1000 code point cap after CRLF normalization", async () => {
    const id = await cocktail();
    const guest = await barGuest();
    // 500 lines, 499 separators: 1000 characters with \n and 1499 with \r\n.
    const lines = [...Array(499).fill("a"), "aa"].join("\r\n");
    const ok = await put(id, guest.headers, { rating: 4, comment: lines });
    expect(ok.status).toBe(201);
    expect(Array.from(ok.body.review.comment as string)).toHaveLength(1000);
    expect((await put(id, guest.headers, { rating: 4, comment: "🍸".repeat(1000) })).status).toBe(200);
    const long = await put(id, guest.headers, { rating: 4, comment: "🍸".repeat(1001) });
    expect(long.status).toBe(422);
    expect(long.error.details.fields).toMatchObject([{ field: "comment", code: "too_big" }]);
  });

  it("stores non-space whitespace as null", async () => {
    const result = await put(await cocktail(), (await barGuest()).headers, { rating: 4, comment: "\n\t\u00A0" });
    expect(result.status).toBe(201);
    expect(result.body.review.comment).toBeNull();
  });

  it("refuses unknown keys, bounding what it echoes", async () => {
    const id = await cocktail();
    const { headers } = await barGuest();
    const typo = await put(id, headers, { rating: 4, coment: "typo" });
    expect([typo.status, typo.error.code]).toEqual([422, "VALIDATION_ERROR"]);
    expect(typo.error.details.fields).toMatchObject([{ field: "coment", code: "unrecognized_keys" }]);
    const many = Object.fromEntries(Array.from({ length: 200 }, (_, index) => [`${index}${"k".repeat(900)}`, 1]));
    const flood = await put(id, headers, { rating: 4, ...many });
    expect(flood.error.details).toMatchObject({ truncated: true, totalIssues: 200 });
    expect(JSON.stringify(flood.error).length).toBeLessThan(40_000);
    expect(await reviewRows(id)).toHaveLength(0);
  });

  it("refuses a bad content type, bad JSON, a non-object body and unknown or malformed ids", async () => {
    const id = await cocktail();
    const { headers } = await barGuest();
    const text = await put(id, { ...headers, "content-type": "text/plain" }, "{}");
    expect([text.status, text.error.code]).toEqual([415, "UNSUPPORTED_MEDIA_TYPE"]);
    for (const body of ["{", "null", "[]", "4", '"x"']) {
      const result = await put(id, headers, body);
      expect([body, result.status, result.error.code]).toEqual([body, 400, "BAD_REQUEST"]);
    }
    expect((await put("nope", headers)).status).toBe(400);
    expect((await remove("nope", headers)).status).toBe(400);
    expect((await list("nope", headers)).status).toBe(400);
    expect((await put(MISSING, headers)).status).toBe(404);
    expect((await remove(MISSING, headers)).status).toBe(404);
    expect((await list(MISSING, headers)).status).toBe(404);
  });

  it.each(["?limit=101", "?limit=0", "?offset=-1", "?sort=dropTable"])("refuses %s", async (query) => {
    const result = await list(await cocktail(), (await barGuest()).headers, query);
    expect([result.status, result.error.code]).toEqual([422, "VALIDATION_ERROR"]);
  });
});

describe("T10 retained hide", () => {
  it("survives edit, self-delete and resubmission", async () => {
    const id = await cocktail();
    const guest = await barGuest();
    await put(id, guest.headers, { rating: 5, comment: "Great" });
    const hide = await prepareModeratorHide(id, guest.id);
    await hide();

    const expectExcluded = async () => {
      const page = await list(id, guest.headers);
      expect(page.body.items).toEqual([]);
      expect(page.body.aggregate).toEqual({ averageRating: null, reviewCount: 0 });
      expect((await getEligibleHighRaterComments([id])).get(id)).toEqual([]);
    };

    const edit = await put(id, guest.headers, { rating: 5, comment: "Still great" });
    expect([edit.status, edit.body.review.visibility]).toEqual([200, "hidden"]);
    expect(edit.body.aggregate).toEqual({ averageRating: null, reviewCount: 0 });
    expect(JSON.stringify(edit.body)).not.toContain("Private note");
    await expectExcluded();

    const gone = await remove(id, guest.headers);
    expect(gone.status).toBe(200);
    expect(gone.body).toEqual({ deleted: true, cocktailId: id, aggregate: { averageRating: null, reviewCount: 0 } });
    expect(await reviewRows(id)).toHaveLength(0);
    expect(await hideRows(id)).toHaveLength(1);
    expect((await remove(id, guest.headers)).status).toBe(404);

    const again = await put(id, guest.headers, { rating: 5, comment: "Fresh" });
    expect([again.status, again.body.review.visibility]).toEqual([201, "hidden"]);
    await expectExcluded();
    expect((await list(id, guest.headers)).body.viewerReview).toMatchObject({ visibility: "hidden" });
  });
});

describe("T11 concurrency", () => {
  it("keeps one review per author when first submissions collide", async () => {
    for (let round = 0; round < 3; round++) {
      const id = await cocktail();
      const guest = await barGuest();
      const results = await Promise.all([
        put(id, guest.headers, { rating: 4 }),
        put(id, guest.headers, { rating: 5 }),
      ]);
      expect(results.map((result) => result.status).sort()).toEqual([200, 201]);
      expect(await reviewRows(id)).toHaveLength(1);
    }
  });

  it("keeps visibility in step with a concurrent hide", async () => {
    for (let round = 0; round < 5; round++) {
      const id = await cocktail();
      const guest = await barGuest();
      await put(id, guest.headers);
      const hide = await prepareModeratorHide(id, guest.id);
      const [first, second] = await Promise.all([
        put(id, guest.headers, { rating: 4 }),
        put(id, guest.headers, { rating: 5 }),
        hide(),
      ]);
      expect([first.status, second.status]).toEqual([200, 200]);
      const rows = await reviewRows(id);
      expect(rows).toHaveLength(1);
      expect(await hideRows(id)).toHaveLength(1);
      expect(rows[0]!.visibility).toBe("hidden");
    }
  });

  it("waits for the pair lock and then sees the committed hide", async () => {
    const id = await cocktail();
    const guest = await barGuest();
    await secondConnection(async (client) => {
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`${id}:${guest.id}`]);
      const pending = put(id, guest.headers);
      await lockWaiters(1);
      await client.query(
        "INSERT INTO review_hides (id, cocktail_id, author_user_id, hidden_by_actor_type) VALUES ($1, $2, $3, 'cohost')",
        [uuidv7(), id, guest.id],
      );
      await client.query("COMMIT");
      const result = await pending;
      expect([result.status, result.body.review.visibility]).toEqual([201, "hidden"]);
    });
  });

  it("waits for an exclusive author lock", async () => {
    const id = await cocktail();
    const guest = await barGuest();
    await secondConnection(async (client) => {
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`author:${guest.id}`]);
      const pending = put(id, guest.headers);
      await lockWaiters(1);
      expect(await reviewRows(id)).toHaveLength(0);
      await client.query("COMMIT");
      expect((await pending).status).toBe(201);
    });
  });

  /** Deletes `row` in an open transaction, so the review insert blocks on its foreign key. */
  async function raceDelete(table: "cocktails" | "user_profiles", rowId: string, request: () => ReturnType<typeof put>) {
    return secondConnection(async (client) => {
      await client.query("BEGIN");
      await client.query(`DELETE FROM ${table} WHERE id = $1`, [rowId]);
      const pending = request();
      await lockWaiters(1);
      await client.query("COMMIT");
      return pending;
    });
  }

  it("answers 401 when the author is purged under the insert", async () => {
    const id = await cocktail();
    const guest = await barGuest();
    const result = await raceDelete("user_profiles", guest.id, () => put(id, guest.headers));
    expect([result.status, result.error.code]).toEqual([401, "GOOGLE_AUTH_REQUIRED"]);
    expect(await reviewRows(id)).toHaveLength(0);
  });

  it("answers 404 when the cocktail is deleted under the insert", async () => {
    const id = await cocktail();
    const guest = await barGuest();
    const result = await raceDelete("cocktails", id, () => put(id, guest.headers));
    expect([result.status, result.error.code]).toEqual([404, "NOT_FOUND"]);
    expect(await reviewRows(id)).toHaveLength(0);
  });

  it("answers 404 when the cocktail is deleted under an update", async () => {
    const id = await cocktail();
    const guest = await barGuest();
    await put(id, guest.headers);
    const result = await raceDelete("cocktails", id, () => put(id, guest.headers));
    expect(result.status).toBe(404);
    expect(await reviewRows(id)).toHaveLength(0);
  });

  describe("against DELETE /cocktails/{id}", () => {
    const deleteCocktail = async (id: string, headers: Headers_) => {
      const request = new Request(`${ORIGIN}/api/v1/cocktails/${id}?expectedReviewCount=0`, {
        method: "DELETE",
        headers,
      });
      return cocktailDeleteRoute(request, { params: Promise.resolve({ cocktailId: id }) });
    };

    /** The statements of this database's backends that are blocked on a lock. */
    const blockedQueries = async () =>
      (
        await secondConnection((client) =>
          client.query<{ query: string }>(
            "SELECT query FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'",
          ),
        )
      ).rows.map((row) => row.query);

    it("asks for confirmation when the review commits first", async () => {
      const id = await cocktail();
      const admin = await bearer("admin");
      const guest = await barGuest();
      await secondConnection(async (client) => {
        // Holds the upsert open after its insert, with the foreign key's lock on the cocktail row.
        await client.query(`
          CREATE FUNCTION ver005_gate() RETURNS trigger LANGUAGE plpgsql AS
            $$ BEGIN PERFORM pg_advisory_xact_lock(5005); RETURN NULL; END $$;
          CREATE TRIGGER ver005_gate AFTER INSERT ON reviews FOR EACH ROW EXECUTE FUNCTION ver005_gate();
        `);
        let reviewing: ReturnType<typeof put> | undefined;
        let deleting: Promise<Response> | undefined;
        try {
          await client.query("SELECT pg_advisory_lock(5005)");
          reviewing = put(id, guest.headers);
          await lockWaiters(1);
          deleting = deleteCocktail(id, admin);
          await lockWaiters(2);
          await client.query("SELECT pg_advisory_unlock(5005)");

          expect((await reviewing)!.status).toBe(201);
          const response = (await deleting)!;
          expect(response.status).toBe(409);
          expect((await response.json()).error).toMatchObject({
            code: "CONFIRMATION_REQUIRED",
            details: { reviewCount: 1 },
          });
        } finally {
          await client.query("SELECT pg_advisory_unlock_all()");
          // Both requests must finish before the trigger they run through is dropped.
          await Promise.allSettled([reviewing, deleting]);
          await client.query("DROP TRIGGER ver005_gate ON reviews; DROP FUNCTION ver005_gate()");
        }
      });
      expect(await reviewRows(id)).toHaveLength(1);
      expect(await getDb().select().from(schema.cocktails).where(eq(schema.cocktails.id, id))).toHaveLength(1);
    });

    it("answers the review 404 when the delete commits first", async () => {
      const id = await unmakeableCocktail();
      const admin = await bearer("admin");
      const guest = await barGuest();
      await secondConnection(async (client) => {
        await client.query("BEGIN");
        // Stalls the delete inside its cascade, after it has removed the cocktail row.
        await client.query("SELECT 1 FROM recipe_items WHERE cocktail_id = $1 FOR UPDATE", [id]);
        const deleting = deleteCocktail(id, admin);
        await lockWaiters(1);
        const reviewing = put(id, guest.headers);
        await lockWaiters(2);
        // Past its existence check and waiting on the foreign key, so the answer comes from 23503.
        expect(await blockedQueries()).toContainEqual(expect.stringMatching(/^insert into "reviews"/));
        await client.query("COMMIT");
        const response = await deleting;
        expect(response.status).toBe(200);
        expect(await response.json()).toMatchObject({ deleted: true, deletedReviewCount: 0 });
        const result = await reviewing;
        expect([result.status, result.error.code]).toEqual([404, "NOT_FOUND"]);
      });
      expect(await reviewRows(id)).toHaveLength(0);
      expect(await getDb().select().from(schema.cocktails).where(eq(schema.cocktails.id, id))).toHaveLength(0);
    });
  });
});

describe("T12 Hard Ban 3", () => {
  it.each(["read", "write", "admin"] as const)("lets a %s token list but never write", async (scope) => {
    const id = await cocktail();
    await put(id, (await barGuest()).headers);
    const token = await bearer(scope);
    const page = await list(id, token);
    expect(page.status).toBe(200);
    expect(page.body.viewerReview).toBeNull();
    for (const header of ["x-ratelimit-limit", "x-ratelimit-remaining", "x-ratelimit-reset"]) {
      expect(page.headers.get(header)).not.toBeNull();
    }
    for (const result of [await put(id, token), await remove(id, token)]) {
      expect([result.status, result.error.code]).toEqual([403, "API_TOKEN_ACTION_FORBIDDEN"]);
      expect(result.error.details).toEqual({ reason: "review_authorship_requires_google_profile" });
    }
    expect(await reviewRows(id)).toHaveLength(1);
  });
});

describe("T13 credential precedence", () => {
  const cleared = (cookies: string[], name: string) => cookies.some((c) => c.startsWith(`${name}=;`));

  it.each(["expired", "unknown"])("treats a Guest Pass with an %s hb_identity as anonymous", async (kind) => {
    const id = await cocktail();
    const stale =
      kind === "expired"
        ? (await user(`stale${++serial}@example.com`, "Stale", new Date(Date.now() - 1000))).identity
        : `hb_identity=${generateOpaqueToken()}`;
    const headers = cookieHeaders(stale, await guestPassCookie());

    const page = await list(id, headers);
    expect(page.status).toBe(200);
    expect(page.body.viewerReview).toBeNull();
    expect(cleared(page.cookies, "hb_identity")).toBe(true);

    for (const result of [await put(id, headers), await remove(id, headers)]) {
      expect([result.status, result.error.code]).toEqual([401, "GOOGLE_AUTH_REQUIRED"]);
      expect(cleared(result.cookies, "hb_identity")).toBe(true);
      expect(cleared(result.cookies, "hb_guest_pass")).toBe(false);
    }
  });

  it("asks an anonymous Guest Pass holder to sign in", async () => {
    const result = await put(await cocktail(), cookieHeaders(await guestPassCookie()));
    expect([result.status, result.error.code]).toEqual([401, "GOOGLE_AUTH_REQUIRED"]);
  });

  it.each([
    [{ expired: true }, "GUEST_PASS_EXPIRED"],
    [{ epochOffset: 1 }, "GUEST_PASS_REVOKED"],
  ])("answers %j with %s and keeps hb_identity", async (options, code) => {
    const id = await cocktail();
    const guest = await barGuest();
    const headers = cookieHeaders(guest.identity, await guestPassCookie(options));
    for (const result of [await put(id, headers), await remove(id, headers)]) {
      expect([result.status, result.error.code]).toEqual([401, code]);
      expect(cleared(result.cookies, "hb_identity")).toBe(false);
    }
  });
});

describe("T14 CSRF and display sessions", () => {
  it.each([{ origin: "https://evil.example" }, {}])("refuses a cookie write with origin %j", async (origin) => {
    const id = await cocktail();
    const { headers } = await barGuest();
    const forged: Headers_ = { cookie: headers.cookie!, ...(origin as Headers_) };
    for (const result of [await put(id, forged), await remove(id, forged)]) {
      expect([result.status, result.error.code]).toEqual([400, "BAD_REQUEST"]);
      expect(result.error.details).toEqual({ reason: "csrf_origin_mismatch" });
    }
    expect(await reviewRows(id)).toHaveLength(0);
  });

  it("checks a display session's health before its scope on all three routes", async () => {
    const id = await cocktail();
    for (const [revoked, status, code] of [
      [false, 403, "FORBIDDEN_SCOPE"],
      [true, 401, "DISPLAY_SESSION_REVOKED"],
    ] as const) {
      const headers = await display(revoked);
      for (const result of [await list(id, headers), await put(id, headers), await remove(id, headers)]) {
        expect([result.status, result.error.code]).toEqual([status, code]);
        expect(result.cookies.some((c) => c.startsWith("hb_display=;"))).toBe(revoked);
      }
    }
  });
});

describe("review write quota (#98)", () => {
  // Frozen, so no bucket refills between two requests.
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    // Earlier suites charged the same Co-Host.
    resetRateLimitStateForTest();
  });
  afterEach(() => void vi.useRealTimers());

  it("refuses a user's writes past the burst, across PUT and DELETE, without throttling another user", async () => {
    const id = await cocktail();
    const guest = await barGuest();
    for (let i = 0; i < 10; i++) {
      const result = i % 2 === 0 ? await put(id, guest.headers) : await remove(id, guest.headers);
      expect(result.status).toBeLessThan(300);
      expect(result.headers.get("x-ratelimit-limit")).toBe("30");
      expect(result.headers.get("x-ratelimit-remaining")).toBe(String(9 - i));
      expect(result.headers.get("x-ratelimit-reset")).toMatch(/^\d+$/);
    }
    for (const result of [await put(id, guest.headers), await remove(id, guest.headers)]) {
      expect([result.status, result.error.code, result.error.details.bucket]).toEqual([
        429,
        "RATE_LIMITED",
        "review_mutation",
      ]);
      expect(Number(result.headers.get("retry-after"))).toBeGreaterThan(0);
      expect(result.headers.get("x-ratelimit-remaining")).toBe("0");
    }
    expect(await reviewRows(id)).toHaveLength(0);
    expect((await put(id, (await barGuest()).headers)).status).toBe(201);
    const host = await user(HOST_EMAIL.replace("cohost", "cohost-two"), "Sam Guest");
    expect((await put(id, cookieHeaders(host.identity, await guestPassCookie()))).status).toBe(201);
  });

  it("charges a Co-Host by user, and never a Guest Pass without a Google sign-in", async () => {
    const id = await cocktail();
    const [stored] = await getDb()
      .select()
      .from(schema.userProfiles)
      .where(eq(schema.userProfiles.verifiedEmail, HOST_EMAIL));
    const hostId = stored?.id ?? (await user(HOST_EMAIL, "Casey Host")).id;
    const signIn = async () => {
      const raw = generateOpaqueToken();
      await getDb()
        .insert(schema.userSessions)
        .values({
          id: uuidv7(),
          userProfileId: hostId,
          tokenHash: sha256Bytes(raw),
          deploymentGen: "1",
          expiresAt: new Date(Date.now() + DAY),
        });
      return cookieHeaders(`hb_identity=${raw}`);
    };
    const first = await put(id, await signIn());
    expect(first.status).toBe(201);
    expect(first.headers.get("x-ratelimit-remaining")).toBe("9");
    // A second session of the same user shares the bucket.
    const second = await put(id, await signIn());
    expect(second.status).toBe(200);
    expect(second.headers.get("x-ratelimit-remaining")).toBe("8");

    const pass = cookieHeaders(await guestPassCookie());
    for (let i = 0; i < 12; i++) {
      const result = await put(id, pass);
      expect([result.status, result.error.code]).toEqual([401, "GOOGLE_AUTH_REQUIRED"]);
      expect(result.headers.get("x-ratelimit-limit")).toBeNull();
    }
  });
});

describe("OpenAPI", () => {
  it("documents the three review operations", () => {
    const { paths } = buildOpenApiDocument();
    const reviews = paths!["/api/v1/cocktails/{cocktailId}/reviews"]!;
    const mine = paths!["/api/v1/cocktails/{cocktailId}/reviews/me"]!;
    expect(reviews.get).toBeDefined();
    for (const operation of [mine.put!, mine.delete!]) {
      expect(operation.description).toContain("Hard Ban 3");
      expect(JSON.stringify(operation.security)).not.toContain("BearerAuth");
    }
  });
});
