// VER-006 T4-T11 (STR-031) and the same-second edit check (VER-005 DI-N1), against PostgreSQL 18.
import { eq } from "drizzle-orm";
import { v7 as uuidv7 } from "uuid";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { POST as rotateRoute } from "@/app/api/v1/access/house-code/route";
import { GET as openApiRoute } from "@/app/api/v1/openapi.json/route";
import { GET as deckRoute } from "@/app/api/v1/promotion/deck/route";
import { GET as previewRoute } from "@/app/api/v1/promotion/preview/route";
import { GET as settingsRoute, PUT as putRoute } from "@/app/api/v1/promotion/settings/route";
import { closeDb, getDb } from "@/db";
import * as schema from "@/db/schema";
import { resetEnvForTest } from "@/env";
import { bootstrapGuestAccessPolicy } from "@/modules/access/bootstrap";
import { generateApiToken, generateOpaqueToken, sha256Bytes, signGuestPassToken, verifyRollingQrToken } from "@/modules/access/crypto";
import { mintRollingQrToken, mintRollingQrTokensForDeck } from "@/modules/access/projections";
import { flushThrottledWritesForTest } from "@/modules/access/rate-limit";
import { deleteCocktail, setCatalogWriteAdaptersForTest } from "@/modules/catalog/write-service";
import { handleDeckRequest, matchesIfNoneMatch } from "@/modules/promotion/deck-service";
import { ensurePromotionModeSettings } from "@/modules/promotion/projections";
import { createMigratedDb, type EphemeralDb } from "../foundation/helpers/pg-fixtures";

vi.mock("@/modules/access/projections", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/modules/access/projections")>();
  return {
    ...actual,
    mintRollingQrToken: vi.fn(actual.mintRollingQrToken),
    mintRollingQrTokensForDeck: vi.fn(actual.mintRollingQrTokensForDeck),
  };
});

vi.mock("@/modules/promotion/projections", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/modules/promotion/projections")>();
  return { ...actual, ensurePromotionModeSettings: vi.fn(actual.ensurePromotionModeSettings) };
});

const ORIGIN = "http://127.0.0.1:3000";
const HOST_EMAIL = "cohost@example.com";
const DAY = 86_400_000;
const BUCKET_START = 1_797_630_300;
const ROTATION = { slideDurationSeconds: 15, rotateCommentsWithinSlide: true, commentRotationSeconds: 5 };

let database: EphemeralDb;
let host: Headers_;

type Headers_ = Record<string, string>;
type Route = (request: Request) => Promise<Response>;

/** Every response is checked for the mandatory headers and for leaks. */
async function send(route: Route, headers: Headers_, init: { method?: string; body?: string } = {}) {
  const response = await route(new Request(`${ORIGIN}/api/v1/promotion`, { ...init, headers }));
  const text = await response.text();
  expect(response.headers.get("x-robots-tag")).toBe("noindex, nofollow");
  expect(response.headers.get("x-request-id")).toMatch(/^req_/);
  expect(text).not.toContain(HOST_EMAIL);
  expect(text).not.toMatch(/googleusercontent|guest\d+@example\.com/);
  return { status: response.status, headers: response.headers, text, body: text ? JSON.parse(text) : null };
}

const deckAt =
  (nowUnix: number): Route =>
  (request) =>
    handleDeckRequest(request, { clock: () => nowUnix });
const getSettings = (headers: Headers_) => send(settingsRoute, headers);
const preview = (headers: Headers_) => send(previewRoute, headers);
const update = (overrides: object = {}) => ({
  rotationSettings: ROTATION,
  pinnedCocktailIds: [] as string[],
  excludedCocktailIds: [] as string[],
  ...overrides,
});
const put = (headers: Headers_, body: unknown, extra: Headers_ = {}) =>
  send(putRoute, { "content-type": "application/json", ...headers, ...extra }, { method: "PUT", body: JSON.stringify(body) });

let serial = 0;

async function ingredient(inStock = true, name = `Ingredient ${++serial}`) {
  const id = uuidv7();
  await getDb().insert(schema.canonicalIngredients).values({ id, name, category: "other", directInStock: inStock });
  return id;
}

interface CocktailOptions {
  name?: string;
  inStock?: boolean;
  hero?: boolean;
}

async function addItem(cocktailId: string, ingredientId: string, displayOrder: number, pinnedBottleId?: string) {
  await getDb()
    .insert(schema.recipeItems)
    .values({ id: uuidv7(), cocktailId, ingredientId, pinnedBottleId, unit: "top", displayOrder });
}

async function addHero(cocktailId: string, displayOrder = 0) {
  const id = uuidv7();
  await getDb().insert(schema.cocktailPhotos).values({
    id,
    cocktailId,
    isHero: true,
    displayOrder,
    thumbWidth: 320,
    thumbHeight: 213,
    thumbByteSize: 10,
    detailWidth: 1200,
    detailHeight: 800,
    detailByteSize: 10,
    displayWidth: 2048,
    displayHeight: 1365,
    displayByteSize: 10,
  });
  return id;
}

async function cocktail({ name, inStock = true, hero = true }: CocktailOptions = {}) {
  const id = uuidv7();
  await getDb()
    .insert(schema.cocktails)
    .values({ id, name: name ?? `Cocktail ${++serial}`, preparationSteps: ["Stir"] });
  const ingredientId = await ingredient(inStock);
  await addItem(id, ingredientId, 0);
  const photoId = hero ? await addHero(id) : null;
  return { id, ingredientId, photoId };
}

async function session(email: string) {
  const id = uuidv7();
  await getDb()
    .insert(schema.userProfiles)
    .values({ id, googleSub: `sub-${id}`, displayName: "Riley", verifiedEmail: email, avatarHash16: "0123456789abcdef" });
  const raw = generateOpaqueToken();
  await getDb()
    .insert(schema.userSessions)
    .values({
      id: uuidv7(),
      userProfileId: id,
      tokenHash: sha256Bytes(raw),
      deploymentGen: "1",
      expiresAt: new Date(Date.now() + DAY),
    });
  return { id, cookie: `hb_identity=${raw}` };
}

async function review(cocktailId: string, rating: number, comment: string, updatedAt: Date) {
  const author = await session(`guest${++serial}@example.com`);
  const id = uuidv7();
  await getDb()
    .insert(schema.reviews)
    .values({ id, cocktailId, authorUserId: author.id, ratingHalfStars: rating * 2, comment, updatedAt });
  return id;
}

/** A new session each time, so no test runs into the per-display check-in quota. */
async function display(values: Partial<typeof schema.promotionDisplaySessions.$inferInsert> = {}) {
  const id = uuidv7();
  const raw = generateOpaqueToken();
  await getDb()
    .insert(schema.promotionDisplaySessions)
    .values({ id, tokenHash: sha256Bytes(raw), pairedByActorType: "cohost_browser", pairedByLabel: "Host", ...values });
  return { id, cookie: `hb_display=${raw}` };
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

async function guestPass() {
  const [policy] = await getDb().select().from(schema.guestAccessPolicy);
  const iat = Math.floor(Date.now() / 1000);
  return `hb_guest_pass=${signGuestPassToken({ v: 1, ep: policy!.accessEpoch, iat, exp: iat + 3600, src: "code" })}`;
}

const storedState = async () => ({
  settings: await getDb().select().from(schema.promotionModeSettings),
  overrides: await getDb().select().from(schema.promotionCocktailOverrides),
});

const slideIds = (body: { slides: { cocktailId: string }[] }) => body.slides.map((slide) => slide.cocktailId);

beforeAll(async () => {
  database = await createMigratedDb("ver006_deck");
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
  vi.spyOn(console, "warn").mockImplementation(() => {});
  await bootstrapGuestAccessPolicy(getDb());
  host = { cookie: (await session(HOST_EMAIL)).cookie, origin: ORIGIN };
}, 60_000);

afterAll(async () => {
  await closeDb();
  await database.drop();
  vi.unstubAllEnvs();
  resetEnvForTest();
});

beforeEach(async () => {
  await getDb().delete(schema.cocktails);
  await getDb().delete(schema.stockedBottles);
  await getDb().delete(schema.canonicalIngredients);
  await getDb().update(schema.promotionModeSettings).set(ROTATION);
});

describe("T4: deck authorization", () => {
  it("serves only an active display session", async () => {
    const active = await display();
    const ok = await send(deckRoute, { cookie: active.cookie });
    expect(ok.status).toBe(200);
    expect(ok.headers.get("cache-control")).toBe("private, no-cache");
    expect(ok.headers.get("vary")).toBe("Cookie");
    expect(ok.headers.get("etag")).toBe(`"${ok.body.deckVersion}"`);
    expect(ok.headers.get("x-ratelimit-limit")).toBe("10");

    const rejected = [
      { display: await display({ revokedAt: new Date(), revokedReason: "individual" }), code: "DISPLAY_SESSION_REVOKED" },
      { display: await display({ createdAt: new Date(Date.now() - 31 * DAY) }), code: "DISPLAY_SESSION_EXPIRED" },
    ];
    for (const { display: session_, code } of rejected) {
      const result = await send(deckRoute, { cookie: session_.cookie });
      expect([result.status, result.body.error.code]).toEqual([401, code]);
      expect(result.headers.get("set-cookie")).toMatch(/^hb_display=;.*Max-Age=0/);
    }

    for (const cookie of [host.cookie!, await guestPass()]) {
      const result = await send(deckRoute, { cookie });
      expect([result.status, result.body.error.code]).toEqual([403, "PROMOTION_DISPLAY_REQUIRED"]);
    }

    const token = await send(deckRoute, await bearer("admin"));
    expect([token.status, token.body.error.code]).toEqual([403, "API_TOKEN_ACTION_FORBIDDEN"]);
    expect(token.body.error.details).toEqual({ reason: "PROMOTION_MODE_FORBIDDEN" });
  });

  it("limits check-ins to 10 a minute per display", async () => {
    const { cookie } = await display();
    for (let i = 0; i < 10; i++) expect((await send(deckRoute, { cookie })).status).toBe(200);
    const limited = await send(deckRoute, { cookie });
    expect([limited.status, limited.body.error.code]).toEqual([429, "RATE_LIMITED"]);
    expect(Number(limited.headers.get("retry-after"))).toBeGreaterThan(0);
  });

  it("fails closed with a retryable 503 on a database error", async () => {
    const { cookie } = await display();
    const result = await send(
      (request) =>
        handleDeckRequest(request, {
          getAggregateRatings: () => Promise.reject(Object.assign(new Error("boom"), { code: "XX000" })),
          listMakeableCocktailsWithHeroAndKeyIngredients: async () => [
            {
              cocktailId: uuidv7(),
              name: "A",
              description: null,
              tags: [],
              isMakeable: true,
              heroPhoto: { photoId: uuidv7(), displayUrl: "/d", thumbUrl: "/t", width: 1, height: 1 },
              keyIngredients: [],
            },
          ],
        }),
      { cookie },
    );
    expect([result.status, result.body.error.code, result.body.error.retryable]).toEqual([
      503,
      "SERVICE_UNAVAILABLE",
      true,
    ]);
  });
});

/** C1-C7 of VER-006 T5. */
async function seedDeck() {
  const c1 = await cocktail({ name: "Vesper" });
  const c2 = await cocktail({ name: "Zombie" });
  const c3 = await cocktail({ name: "aperol Spritz" });
  const c4 = await cocktail({ name: "Negroni" });
  const c5 = await cocktail({ name: "Boulevardier" });
  const c6 = await cocktail({ name: "Last Word", inStock: false });
  const c7 = await cocktail({ name: "Martini", hero: false });
  const saved = await put(
    host,
    update({ pinnedCocktailIds: [c2.id, c1.id, c6.id], excludedCocktailIds: [c5.id] }),
  );
  expect(saved.status).toBe(200);
  return { c1, c2, c3, c4, c5, c6, c7 };
}

describe("T5: deck assembly", () => {
  it("orders pins first, filters ineligible cocktails and hydrates slides", async () => {
    const { c1, c2, c3, c4 } = await seedDeck();
    // Six more required items, one pinned to a bottle, so the list is capped.
    const gin = await ingredient(false, "Gin");
    const bottle = uuidv7();
    await getDb().insert(schema.stockedBottles).values({ id: bottle, ingredientId: gin, brandName: "Plymouth" });
    await addItem(c4.id, gin, 1, bottle);
    for (let order = 2; order <= 6; order++) await addItem(c4.id, await ingredient(true, `Extra ${order}`), order);

    const at = (second: number) => new Date(Date.UTC(2026, 11, 1, 0, 0, second));
    const lower = await review(c4.id, 4, "Good", at(9));
    const older = await review(c4.id, 5, "Great", at(1));
    const newer = await review(c4.id, 5, "Superb", at(2));
    await review(c4.id, 3.5, "Fine", at(3));
    // Equal rating and time, so only reviewId orders them; the higher id goes in first.
    const tied = ["ffffffff", "eeeeeeee"].map((head) => `${head}-0000-7000-8000-000000000000`);
    for (const id of tied) {
      const author = await session(`guest${++serial}@example.com`);
      await getDb()
        .insert(schema.reviews)
        .values({ id, cocktailId: c3.id, authorUserId: author.id, ratingHalfStars: 10, comment: "Tie", updatedAt: at(5) });
    }

    const viewer = await display();
    const { body } = await send(deckRoute, { cookie: viewer.cookie });
    expect(slideIds(body)).toEqual([c2.id, c1.id, c3.id, c4.id]);
    expect(body.slides.map((s: { isPinned: boolean }) => s.isPinned)).toEqual([true, true, false, false]);

    const negroni = body.slides[3];
    expect(negroni.keyIngredients).toHaveLength(6);
    expect(negroni.keyIngredients[1]).toBe("Plymouth");
    expect(negroni.aggregateRating).toEqual({ averageRating: 4.4, reviewCount: 4 });
    expect(negroni.highRaterComments.map((c: { reviewId: string }) => c.reviewId)).toEqual([newer, older, lower]);
    expect(body.slides[2].highRaterComments.map((c: { reviewId: string }) => c.reviewId)).toEqual([...tied].reverse());
    expect(negroni.heroPhoto).toEqual({
      photoId: c4.photoId,
      displayUrl: `/api/v1/media/cocktails/${c4.photoId}/display`,
      width: 2048,
      height: 1365,
    });
    expect(body.slides[0].aggregateRating).toEqual({ averageRating: null, reviewCount: 0 });
    expect(body.slides[0].highRaterComments).toEqual([]);
    const [policy] = await getDb().select().from(schema.guestAccessPolicy);
    const tokenPayload = (url: string) => {
      expect(url.startsWith(`${ORIGIN}/enter/qr?t=`)).toBe(true);
      const result = verifyRollingQrToken(new URL(url).searchParams.get("t")!, policy!.accessEpoch);
      if (!result.valid) throw new Error(`invalid Rolling QR Token: ${result.reason}`);
      return result.payload;
    };
    expect(tokenPayload(body.standbyQrUrl)).toMatchObject({ cid: null, dsid: viewer.id });
    for (const slide of body.slides as { cocktailId: string; qrUrl: string }[]) {
      expect(tokenPayload(slide.qrUrl)).toMatchObject({ cid: slide.cocktailId, dsid: viewer.id });
    }
  });

  it("returns an empty deck with a standby QR when nothing is eligible", async () => {
    const { status, body } = await send(deckRoute, { cookie: (await display()).cookie });
    expect(status).toBe(200);
    expect(body.slides).toEqual([]);
    expect(body.standbyQrUrl).toContain("/enter/qr?t=");
    expect((await preview(host)).body).toMatchObject({ slides: [], eligibleCount: 0, standbyQrUrl: null });
  });
});

describe("T6: strong ETag check-in", () => {
  it("answers 304 within a bucket and 200 after each change", async () => {
    const kept = await cocktail({ name: "A" });
    const toggled = await cocktail({ name: "B" });
    const reviewId = await review(kept.id, 5, "Great", new Date("2026-12-01T00:00:00Z"));
    const { cookie: firstCookie } = await display();
    let cookie = firstCookie;

    const first = await send(deckAt(BUCKET_START), { cookie });
    let etag = first.headers.get("etag")!;
    expect(etag).toMatch(/^"[^"]+"$/);

    // Polls as a display this process has not stamped, so its own write throttle does not apply.
    const stale = new Date(Date.now() - 16 * 60_000);
    // Inside the 15 minutes, so a check-in must not write.
    const recent = new Date(Date.now() - 14 * 60_000);
    const fresh = await display({ lastCheckInAt: recent });
    expect((await send(deckAt(BUCKET_START), { cookie: fresh.cookie })).status).toBe(200);
    const idle = await display({ lastCheckInAt: stale });
    const lastCheckIn = async () =>
      (await getDb().select().from(schema.promotionDisplaySessions).where(eq(schema.promotionDisplaySessions.id, idle.id)))[0]!
        .lastCheckInAt!.getTime();

    const unchanged = await send(deckAt(BUCKET_START + 30), { cookie: idle.cookie, "if-none-match": `"other", ${etag}` });
    expect(unchanged.status).toBe(304);
    expect(unchanged.text).toBe("");
    expect(unchanged.headers.get("etag")).toBe(etag);
    expect(unchanged.headers.get("content-type")).toBeNull();
    expect(unchanged.headers.get("cache-control")).toBe("private, no-cache");
    expect(unchanged.headers.get("vary")).toBe("Cookie");
    expect(unchanged.headers.get("x-ratelimit-limit")).toBe("10");
    await vi.waitFor(async () => expect(await lastCheckIn()).toBeGreaterThan(stale.getTime()));
    await flushThrottledWritesForTest();
    const [kept15] = await getDb()
      .select()
      .from(schema.promotionDisplaySessions)
      .where(eq(schema.promotionDisplaySessions.id, fresh.id));
    expect(kept15!.lastCheckInAt).toEqual(recent);

    const changed = async (nowUnix = BUCKET_START + 30) => {
      const next = await send(deckAt(nowUnix), { cookie, "if-none-match": etag });
      expect(next.status).toBe(200);
      expect(next.headers.get("etag")).not.toBe(etag);
      etag = next.headers.get("etag")!;
      return next.body;
    };
    const setReview = (values: Partial<typeof schema.reviews.$inferInsert>) =>
      getDb().update(schema.reviews).set(values).where(eq(schema.reviews.id, reviewId));

    await getDb()
      .update(schema.canonicalIngredients)
      .set({ directInStock: false })
      .where(eq(schema.canonicalIngredients.id, toggled.ingredientId));
    expect(slideIds(await changed())).toEqual([kept.id]);

    await getDb().delete(schema.cocktailPhotos).where(eq(schema.cocktailPhotos.id, kept.photoId!));
    const photoId = await addHero(kept.id, 1);
    expect((await changed()).slides[0].heroPhoto.photoId).toBe(photoId);

    await setReview({ comment: "Better", updatedAt: new Date("2026-12-02T00:00:00Z") });
    expect((await changed()).slides[0].highRaterComments[0].comment).toBe("Better");
    await setReview({ visibility: "hidden" });
    expect((await changed()).slides[0].highRaterComments).toEqual([]);
    await setReview({ visibility: "visible" });
    await changed();
    await getDb().delete(schema.reviews).where(eq(schema.reviews.id, reviewId));
    expect((await changed()).slides[0].aggregateRating.reviewCount).toBe(0);

    expect((await put(host, update({ rotationSettings: { ...ROTATION, slideDurationSeconds: 20 } }))).status).toBe(200);
    expect((await changed()).rotationSettings.slideDurationSeconds).toBe(20);
    expect((await put(host, update({ pinnedCocktailIds: [kept.id] }))).status).toBe(200);
    expect((await changed()).slides[0].isPinned).toBe(true);

    // A second display, to stay under 10 check-ins a minute. The tag does not depend on the display.
    ({ cookie } = await display());
    const oldEpoch = (await send(deckAt(BUCKET_START + 30), { cookie })).body;
    const [before] = await getDb().select().from(schema.guestAccessPolicy);
    const rotated = await send(
      rotateRoute,
      { ...host, "content-type": "application/json" },
      { method: "POST", body: JSON.stringify({ confirmEpochRotation: true }) },
    );
    expect(rotated.status).toBe(200);
    const [after] = await getDb().select().from(schema.guestAccessPolicy);
    expect(after!.accessEpoch).toBe(before!.accessEpoch + 1);
    const newEpoch = await changed();
    expect(newEpoch.slides[0].qrUrl).not.toBe(oldEpoch.slides[0].qrUrl);
    expect(newEpoch.standbyQrUrl).not.toBe(oldEpoch.standbyQrUrl);

    const rolled = await changed(BUCKET_START + 1350);
    expect(rolled.slides[0].qrUrl).not.toBe(newEpoch.slides[0].qrUrl);
    expect(Date.parse(rolled.qrTokenExpiresAt) / 1000).toBe(BUCKET_START + 1350 + 2700);
  });

  it("invalidates on two review edits within one second (VER-005 DI-N1)", async () => {
    const { id } = await cocktail();
    const reviewId = await review(id, 5, "First", new Date("2026-12-01T00:00:00.100Z"));
    const { cookie } = await display();
    const before = await send(deckAt(BUCKET_START), { cookie });

    await getDb()
      .update(schema.reviews)
      .set({ comment: "Second", updatedAt: new Date("2026-12-01T00:00:00.900Z") })
      .where(eq(schema.reviews.id, reviewId));
    const after = await send(deckAt(BUCKET_START), { cookie, "if-none-match": before.headers.get("etag")! });

    expect(after.status).toBe(200);
    expect(after.body.slides[0].highRaterComments[0].updatedAt).toBe(
      before.body.slides[0].highRaterComments[0].updatedAt,
    );
    expect(after.body.deckVersion).not.toBe(before.body.deckVersion);
  });

  it("compares tags weakly and accepts the wildcard", () => {
    expect(matchesIfNoneMatch('"a", "b"', '"b"')).toBe(true);
    expect(matchesIfNoneMatch("*", '"b"')).toBe(true);
    expect(matchesIfNoneMatch('W/"b"', '"b"')).toBe(true);
    expect(matchesIfNoneMatch(null, '"b"')).toBe(false);
  });
});

describe("T7: zero-token preview", () => {
  it("shows the deck order and ineligible pins without minting", async () => {
    const { c1, c2, c3, c4, c6 } = await seedDeck();
    const { cookie } = await display();
    vi.mocked(mintRollingQrTokensForDeck).mockClear();
    vi.mocked(mintRollingQrToken).mockClear();

    for (const headers of [host, { ...host, cookie: `${host.cookie}; ${cookie}` }]) {
      const { status, body, headers: sent, text } = await preview(headers);
      expect(status).toBe(200);
      expect(sent.get("cache-control")).toBe("no-store");
      expect(sent.get("vary")).toBe("Cookie");
      expect(slideIds(body)).toEqual([c2.id, c1.id, c3.id, c4.id]);
      expect(body).toMatchObject({ eligibleCount: 4, excludedCount: 1, qrTokenExpiresAt: null, standbyQrUrl: null });
      expect(body.slides.every((s: { qrUrl: unknown }) => s.qrUrl === null)).toBe(true);
      expect(body.slides[0].heroPhoto.thumbUrl).toBe(`/api/v1/media/cocktails/${c2.photoId}/thumb`);
      expect(body.ineligiblePinnedCocktails).toEqual([
        { cocktailId: c6.id, name: "Last Word", pinOrder: 2, reasons: ["NOT_MAKEABLE"] },
      ]);
      expect(text).not.toContain("/enter/qr");
    }
    expect(mintRollingQrTokensForDeck).not.toHaveBeenCalled();
    expect(mintRollingQrToken).not.toHaveBeenCalled();
  });

  it("refuses tokens, displays and guests", async () => {
    const token = await preview(await bearer("admin"));
    expect([token.status, token.body.error.code]).toEqual([403, "API_TOKEN_ACTION_FORBIDDEN"]);
    const tv = await preview({ cookie: (await display()).cookie });
    expect([tv.status, tv.body.error.code]).toEqual([403, "FORBIDDEN_SCOPE"]);
    expect(tv.headers.get("set-cookie")).toBeNull();
    const guest = await preview({ cookie: await guestPass() });
    expect([guest.status, guest.body.error.code]).toEqual([403, "FORBIDDEN_COHOST_REQUIRED"]);
  });
});

describe("missing settings singleton (#234)", () => {
  it.each(["deck", "preview", "settings"] as const)("%s names the cause of its 503 in the log", async (name) => {
    const { route, headers } = {
      deck: { route: deckRoute, headers: { cookie: (await display()).cookie } },
      preview: { route: previewRoute, headers: host },
      settings: { route: settingsRoute, headers: host },
    }[name];
    await getDb().delete(schema.promotionModeSettings);
    // The row stays missing however hard the read tries to create it.
    vi.mocked(ensurePromotionModeSettings).mockResolvedValueOnce(undefined as never);
    // The spy `beforeAll` installed, which must stay in place for the tests after this one.
    const warn = vi.mocked(console.warn);
    warn.mockClear();

    const response = await send(route, headers);
    expect(response.status).toBe(503);
    expect(response.body.error.code).toBe("SERVICE_UNAVAILABLE");
    expect(warn.mock.calls.map(([line]) => JSON.parse(line as string))).toContainEqual({
      level: "warn",
      event: "request_failed_closed",
      requestId: response.headers.get("x-request-id"),
      error: "FailClosed",
      code: "PROMOTION_SETTINGS_MISSING",
    });
  });
});

describe("T8: settings authorization", () => {
  it("admits a Co-Host and scoped tokens", async () => {
    const { cookie } = await display();
    const both = { ...host, cookie: `${host.cookie}; ${cookie}` };
    const read = await getSettings(both);
    expect(read.status).toBe(200);
    expect(read.headers.get("cache-control")).toBe("no-store");
    expect(read.headers.get("vary")).toBe("Authorization, Cookie");
    expect((await put(both, update())).status).toBe(200);

    const writer = await put(await bearer("write"), update());
    expect(writer.status).toBe(200);
    expect(writer.headers.get("x-ratelimit-limit")).toMatch(/^\d+$/);

    const reader = await bearer("read");
    expect((await getSettings(reader)).status).toBe(200);
    const refused = await put(reader, update());
    expect([refused.status, refused.body.error.code]).toEqual([403, "API_TOKEN_INSUFFICIENT_SCOPE"]);
    expect(refused.body.error.details).toEqual({ requiredScope: "write", actualScope: "read" });
  });

  it("rejects a cross-origin save and display sessions", async () => {
    const csrf = await put({ ...host, origin: "https://evil.example" }, update());
    expect([csrf.status, csrf.body.error.code]).toEqual([400, "BAD_REQUEST"]);
    expect(csrf.body.error.details).toEqual({ reason: "csrf_origin_mismatch" });

    const active = await getSettings({ cookie: (await display()).cookie });
    expect([active.status, active.body.error.code]).toEqual([403, "FORBIDDEN_SCOPE"]);
    expect(active.headers.get("set-cookie")).toBeNull();
    const written = await put({ cookie: (await display()).cookie, origin: ORIGIN }, update());
    expect([written.status, written.body.error.code]).toEqual([403, "FORBIDDEN_SCOPE"]);
    expect(written.headers.get("set-cookie")).toBeNull();
    const revoked = await display({ revokedAt: new Date(), revokedReason: "individual" });
    const gone = await getSettings({ cookie: revoked.cookie });
    expect([gone.status, gone.body.error.code]).toEqual([401, "DISPLAY_SESSION_REVOKED"]);
    expect(gone.headers.get("set-cookie")).toMatch(/Max-Age=0/);
    const refused = await put({ cookie: revoked.cookie, origin: ORIGIN }, update());
    expect([refused.status, refused.body.error.code]).toEqual([401, "DISPLAY_SESSION_REVOKED"]);
    expect(refused.headers.get("set-cookie")).toMatch(/Max-Age=0/);
  });
});

describe("T9: validation", () => {
  it("refuses every invalid body and changes nothing", async () => {
    const { id } = await cocktail();
    expect((await put(host, update({ pinnedCocktailIds: [id] }))).status).toBe(200);
    const before = await storedState();
    const many = Array.from({ length: 501 }, () => uuidv7());
    const rotation = (values: object) => update({ rotationSettings: { ...ROTATION, ...values } });
    const invalid = [
      rotation({ slideDurationSeconds: 4 }),
      rotation({ slideDurationSeconds: 61 }),
      rotation({ slideDurationSeconds: 10.5 }),
      rotation({ commentRotationSeconds: 2 }),
      rotation({ commentRotationSeconds: 21 }),
      update({ pinnedCocktailIds: [id, id] }),
      update({ excludedCocktailIds: [id, id.toUpperCase()] }),
      update({ pinnedCocktailIds: [id], excludedCocktailIds: [id.toUpperCase()] }),
      update({ pinnedCocktailIds: [uuidv7()] }),
      update({ excludedCocktailIds: [uuidv7()] }),
      update({ pinnedCocktailIds: ["not-a-uuid"] }),
      update({ expectedUpdatedAt: "yesterday" }),
      update({ unknownField: true }),
      { rotationSettings: ROTATION },
    ];
    // A token each, so the burst limit of one is never reached.
    for (const body of invalid) {
      const result = await put(await bearer("write"), body);
      expect([result.status, result.body.error.code]).toEqual([422, "VALIDATION_ERROR"]);
      expect(result.body.error.details.fields.length).toBeGreaterThan(0);
    }
    // The cap, not the existence check, refuses 501 ids.
    for (const field of ["pinnedCocktailIds", "excludedCocktailIds"]) {
      const result = await put(await bearer("write"), update({ [field]: many }));
      expect(result.status).toBe(422);
      expect(result.body.error.details.fields).toContainEqual(expect.objectContaining({ field, code: "too_big" }));
    }
    const unknown = await put(host, update({ pinnedCocktailIds: [id, uuidv7()] }));
    expect(unknown.body.error.details.fields).toEqual([
      { field: "pinnedCocktailIds.1", code: "unknown_cocktail", message: "No such cocktail." },
    ]);
    const now = new Date().toISOString();
    for (const [body, ifMatch] of [
      [update(), '"nonsense"'],
      [update({ expectedUpdatedAt: "2020-01-01T00:00:00Z" }), `"${now}"`],
    ] as const) {
      expect((await put(host, body, { "if-match": ifMatch })).status).toBe(422);
    }
    expect(await storedState()).toEqual(before);

    const malformed = await send(putRoute, { ...host, "content-type": "application/json" }, { method: "PUT", body: "{" });
    expect(malformed.status).toBe(400);
  });
});

describe("T10: concurrency and persistence", () => {
  it("keeps ineligible pins and enforces the optional token", async () => {
    const eligible = await cocktail();
    const ineligible = await cocktail({ name: "Pending", inStock: false, hero: false });
    const other = await cocktail();
    const reader = await bearer("read");

    const first = await put(host, update({ pinnedCocktailIds: [ineligible.id, eligible.id] }));
    expect(first.status).toBe(200);
    expect(first.body.ineligiblePinnedCocktails).toEqual([
      { cocktailId: ineligible.id, name: "Pending", pinOrder: 0, reasons: ["NOT_MAKEABLE", "NO_HERO_PHOTO"] },
    ]);
    const token = first.body.updatedAt as string;

    const second = await put(host, update({ excludedCocktailIds: [other.id, eligible.id] }), {
      "if-match": `"${token}"`,
    });
    expect(second.status).toBe(200);
    expect(second.body.excludedCocktailIds).toEqual([other.id, eligible.id].sort());
    expect(Date.parse(second.body.updatedAt) - Date.parse(token)).toBeGreaterThanOrEqual(1000);
    expect((await getSettings(reader)).body).toEqual(second.body);

    const before = await storedState();
    const stale = await put(host, update({ expectedUpdatedAt: token }));
    expect([stale.status, stale.body.error.code, stale.body.error.retryable]).toEqual([409, "CONFLICT", false]);
    expect(stale.body.error.details).toEqual({ currentUpdatedAt: second.body.updatedAt });
    expect(await storedState()).toEqual(before);

    const third = await put(host, update({ expectedUpdatedAt: second.body.updatedAt }));
    expect(third.status).toBe(200);
    const fourth = await put(host, update());
    expect(fourth.status).toBe(200);
    expect(Date.parse(fourth.body.updatedAt)).toBeGreaterThan(Date.parse(third.body.updatedAt));
    expect((await storedState()).overrides).toEqual([]);
  });

  it("lets only one of two concurrent saves with the same token through", async () => {
    const { body } = await getSettings(host);
    const results = await Promise.all(
      [1, 2].map(() => put(host, update({ expectedUpdatedAt: body.updatedAt }))),
    );
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
  });

  it("rolls back and answers 503 when the database fails mid-save", async () => {
    const { id } = await cocktail();
    await getDb().execute(
      "CREATE FUNCTION fail_override() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'no'; END $$",
    );
    await getDb().execute(
      "CREATE TRIGGER fail_override BEFORE INSERT ON promotion_cocktail_overrides EXECUTE FUNCTION fail_override()",
    );
    try {
      const before = await storedState();
      const result = await put(host, update({ pinnedCocktailIds: [id] }));
      expect([result.status, result.body.error.code, result.body.error.retryable]).toEqual([
        503,
        "SERVICE_UNAVAILABLE",
        true,
      ]);
      expect(await storedState()).toEqual(before);
    } finally {
      await getDb().execute("DROP FUNCTION fail_override CASCADE");
    }
  });
});

describe("saves overlapping a cocktail delete (DI-1)", () => {
  const remove = (id: string) => deleteCocktail(id, { confirmDeleteReviews: false, expectedReviewCount: null });
  const lockWaiters = async () => {
    const { rows } = await getDb().execute<{ waiting: number }>(
      "SELECT count(*)::int AS waiting FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'",
    );
    return rows[0]!.waiting;
  };

  afterEach(() => setCatalogWriteAdaptersForTest());

  it("waits for a delete in progress, then answers unknown_cocktail", async () => {
    const doomed = await cocktail();
    const kept = await cocktail();
    const body = update({ pinnedCocktailIds: [doomed.id, kept.id] });
    expect((await put(host, body)).status).toBe(200);

    // Pauses the delete after it has locked the cocktail row and before it deletes it.
    let locked!: () => void;
    let resume!: () => void;
    const isLocked = new Promise<void>((resolve) => (locked = resolve));
    const gate = new Promise<void>((resolve) => (resume = resolve));
    setCatalogWriteAdaptersForTest({
      enqueueMediaDeletions: async () => {
        locked();
        await gate;
      },
      triggerOutboxDrain: () => {},
    });

    const deleted = remove(doomed.id);
    await isLocked;
    const saved = put(host, body);
    await vi.waitFor(async () => expect(await lockWaiters()).toBeGreaterThan(0));
    resume();

    await expect(deleted).resolves.toMatchObject({ deleted: true });
    const result = await saved;
    expect(result.status).toBe(422);
    expect(result.body.error.details.fields).toEqual([
      { field: "pinnedCocktailIds.0", code: "unknown_cocktail", message: "No such cocktail." },
    ]);
  });

  it("never deadlocks across unpaced overlaps", async () => {
    setCatalogWriteAdaptersForTest({ enqueueMediaDeletions: async () => {}, triggerOutboxDrain: () => {} });
    const kept = await cocktail();
    for (let run = 0; run < 15; run++) {
      const doomed = await cocktail();
      const body = update({ pinnedCocktailIds: [doomed.id, kept.id] });
      const writer = await bearer("write");
      expect((await put(writer, body)).status).toBe(200);
      const [result, deleted] = await Promise.all([put(writer, body), remove(doomed.id)]);
      expect(deleted.deleted).toBe(true);
      expect([200, 422]).toContain(result.status);
      expect((await storedState()).overrides.map((row) => row.cocktailId)).toEqual([kept.id]);
    }
  });
});

describe("T11: OpenAPI", () => {
  it("publishes the four operations", async () => {
    const response = await openApiRoute(new Request(`${ORIGIN}/api/v1/openapi.json`, { headers: host }));
    const document = await response.json();
    expect(document.openapi).toBe("3.1.0");
    const { paths } = document;
    const operations = {
      deck: paths["/api/v1/promotion/deck"].get,
      preview: paths["/api/v1/promotion/preview"].get,
      read: paths["/api/v1/promotion/settings"].get,
      write: paths["/api/v1/promotion/settings"].put,
    };
    expect(operations.deck.security).toEqual([{ DisplaySessionCookie: [] }]);
    expect(operations.preview.security).toEqual([{ CoHostCookie: [] }]);
    expect(operations.read.security).toEqual([{ CoHostCookie: [] }, { BearerAuth: [] }]);
    expect(operations.write.security).toEqual(operations.read.security);
    expect(Object.keys(document.components.securitySchemes)).toEqual(
      expect.arrayContaining(["DisplaySessionCookie", "CoHostCookie", "BearerAuth"]),
    );
    for (const [name, operation] of Object.entries(operations)) {
      const errors = Object.entries(operation.responses as Record<string, object>).filter(([status]) => Number(status) >= 400);
      expect(errors.length, name).toBeGreaterThan(0);
      for (const [status, response] of errors) {
        expect(JSON.stringify(response), `${name} ${status}`).toContain("#/components/schemas/ApiErrorEnvelope");
      }
    }
    for (const operation of [operations.deck, operations.preview]) expect(operation.description).toContain("Hard Ban 2");
    for (const operation of Object.values(operations)) expect(Object.keys(operation.responses)).toContain("503");
    expect(Object.keys(operations.write.responses)).toEqual(expect.arrayContaining(["400", "409", "422", "429"]));
    const rotationOf = (content: { "application/json": { schema: { properties: Record<string, object> } } }) =>
      content["application/json"].schema.properties.rotationSettings;
    for (const operation of [operations.deck, operations.preview, operations.read, operations.write]) {
      expect(rotationOf(operation.responses["200"].content)).not.toHaveProperty("additionalProperties");
    }
    expect(rotationOf(operations.write.requestBody.content)).toHaveProperty("additionalProperties", false);
  });
});
