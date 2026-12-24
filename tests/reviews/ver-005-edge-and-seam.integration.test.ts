// VER-005 non-functional and edge checks that span all ten CTR-005 operations, against PostgreSQL 16.
import { eq } from "drizzle-orm";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { v7 as uuidv7 } from "uuid";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { DELETE as deleteMineRoute, PUT as putRoute } from "@/app/api/v1/cocktails/[cocktailId]/reviews/me/route";
import { GET as listRoute } from "@/app/api/v1/cocktails/[cocktailId]/reviews/route";
import { DELETE as clearRoute } from "@/app/api/v1/moderation/hides/[hideId]/route";
import { GET as hidesRoute } from "@/app/api/v1/moderation/hides/route";
import { GET as queueRoute } from "@/app/api/v1/moderation/reviews/route";
import { DELETE as bulkRoute } from "@/app/api/v1/moderation/users/[userId]/reviews/route";
import { GET as openApiRoute } from "@/app/api/v1/openapi.json/route";
import { POST as hideRoute } from "@/app/api/v1/reviews/[reviewId]/hide/route";
import { DELETE as hardDeleteRoute } from "@/app/api/v1/reviews/[reviewId]/route";
import { POST as unhideRoute } from "@/app/api/v1/reviews/[reviewId]/unhide/route";
import { closeDb, getDb } from "@/db";
import * as schema from "@/db/schema";
import { resetEnvForTest } from "@/env";
import { bootstrapGuestAccessPolicy } from "@/modules/access/bootstrap";
import { generateApiToken, generateOpaqueToken, sha256Bytes, signGuestPassToken } from "@/modules/access/crypto";
import { getEligibleHighRaterComments, getReviewsExportProjection } from "@/modules/reviews/projections";
import { createEphemeralDb, type EphemeralDb } from "../foundation/helpers/pg-fixtures";

const ORIGIN = "http://127.0.0.1:3000";
const HOST_EMAIL = "cohost@example.com";
const DAY = 86_400_000;

let database: EphemeralDb;
/** Values that no response or export may contain. */
const secrets = new Set<string>([HOST_EMAIL]);

type Headers_ = Record<string, string>;
type Route = (request: Request, context: { params: Promise<never> }) => Promise<Response>;

const OPERATIONS = {
  list: { route: listRoute, method: "GET" },
  put: { route: putRoute, method: "PUT" },
  deleteMine: { route: deleteMineRoute, method: "DELETE" },
  queue: { route: queueRoute, method: "GET" },
  hides: { route: hidesRoute, method: "GET" },
  hide: { route: hideRoute, method: "POST" },
  unhide: { route: unhideRoute, method: "POST" },
  clear: { route: clearRoute, method: "DELETE" },
  hardDelete: { route: hardDeleteRoute, method: "DELETE" },
  bulk: { route: bulkRoute, method: "DELETE" },
} as const;

type Operation = keyof typeof OPERATIONS;

/** Every response is checked for the mandatory headers, the rate-limit headers and leaks. */
async function call(
  operation: Operation,
  headers: Headers_,
  options: { id?: string; query?: string; body?: unknown } = {},
) {
  const { id = "", query = "", body } = options;
  const { route, method } = OPERATIONS[operation];
  const request = new Request(`${ORIGIN}/api/v1/ctr-005${query}`, {
    method,
    headers: { ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  // Each route reads only its own path parameter.
  const params = Promise.resolve({ cocktailId: id, reviewId: id, hideId: id, userId: id }) as Promise<never>;
  const response = await (route as Route)(request, { params });
  const text = await response.text();
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(response.headers.get("x-robots-tag")).toBe("noindex, nofollow");
  expect(response.headers.get("vary")).toBe("Authorization, Cookie");
  const requestId = response.headers.get("x-request-id");
  expect(requestId).toMatch(/^req_/);
  if (response.ok && headers.authorization) {
    for (const header of ["x-ratelimit-limit", "x-ratelimit-remaining", "x-ratelimit-reset"]) {
      expect(response.headers.get(header)).toMatch(/^\d+$/);
    }
  }
  expectNoLeaks(text);
  const json = JSON.parse(text);
  if (!response.ok) expect(json.error.requestId).toBe(requestId);
  return { status: response.status, body: json };
}

function expectNoLeaks(text: string) {
  for (const secret of secrets) expect(text).not.toContain(secret);
  expect(text).not.toMatch(/googleusercontent|hidden_?by_?api_?token|verified_?email/i);
}

let serial = 0;

async function cocktail() {
  const id = uuidv7();
  await getDb()
    .insert(schema.cocktails)
    .values({ id, name: `Cocktail ${++serial}`, preparationSteps: ["Stir"] });
  return id;
}

async function guestPassCookie() {
  const [policy] = await getDb().select().from(schema.guestAccessPolicy);
  const iat = Math.floor(Date.now() / 1000);
  return `hb_guest_pass=${signGuestPassToken({ v: 1, ep: policy!.accessEpoch, iat, exp: iat + 3600, src: "code" })}`;
}

async function user(email: string) {
  const id = uuidv7();
  secrets.add(email);
  await getDb()
    .insert(schema.userProfiles)
    .values({ id, googleSub: `sub-${id}`, displayName: "Riley", verifiedEmail: email, avatarHash16: "0123456789abcdef" });
  const raw = generateOpaqueToken();
  secrets.add(raw);
  await getDb()
    .insert(schema.userSessions)
    .values({
      id: uuidv7(),
      userProfileId: id,
      tokenHash: sha256Bytes(raw),
      deploymentGen: "1",
      expiresAt: new Date(Date.now() + DAY),
    });
  return { id, headers: { cookie: `hb_identity=${raw}`, origin: ORIGIN } as Headers_ };
}

/** `BAR_GUEST_AUTH_UNLOCKED` */
async function barGuest() {
  const { id, headers } = await user(`guest${++serial}@example.com`);
  return { id, headers: { ...headers, cookie: `${headers.cookie}; ${await guestPassCookie()}` } as Headers_ };
}

let host: { id: string; headers: Headers_ };

/** A new token each time, so no test runs into a per-token quota. */
async function bearer(scope: "read" | "admin"): Promise<Headers_> {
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
  secrets.add(id);
  secrets.add(rawToken);
  return { authorization: `Bearer ${rawToken}` };
}

const hideIdOf = async (authorUserId: string) =>
  (await getDb().select().from(schema.reviewHides).where(eq(schema.reviewHides.authorUserId, authorUserId)))[0]!.id;

beforeAll(async () => {
  database = await createEphemeralDb("ver005_edge_and_seam");
  const values = {
    DATABASE_URL: database.url,
    APP_ENV: "test",
    APP_ORIGIN: ORIGIN,
    APP_SIGNING_SECRET: "77".repeat(32),
    GOOGLE_CLIENT_ID: "test-client",
    GOOGLE_CLIENT_SECRET: "test-secret",
    TRUSTED_PROXY_IP_HEADER: "x-forwarded-for",
    COHOST_ALLOWLIST: HOST_EMAIL,
    COHOST_SESSION_GENERATION: "1",
    API_TOKEN_GENERATION: "1",
  };
  for (const [name, value] of Object.entries(values)) vi.stubEnv(name, value);
  resetEnvForTest();
  await migrate(getDb(), { migrationsFolder: "./drizzle" });
  vi.spyOn(console, "log").mockImplementation(() => {});
  await bootstrapGuestAccessPolicy(getDb());
  host = await user(HOST_EMAIL);
});

afterAll(async () => {
  await closeDb();
  await database.drop();
  vi.unstubAllEnvs();
  resetEnvForTest();
});

describe("NFR-003 Promotion Mode freshness", () => {
  it("reflects every lifecycle transition in the High-Rater Comments at once", async () => {
    const id = await cocktail();
    const author = await barGuest();
    const comments = async () => (await getEligibleHighRaterComments([id])).get(id)!;
    const row = async () =>
      (await getDb().select().from(schema.reviews).where(eq(schema.reviews.cocktailId, id)))[0]!;
    const submit = async (rating: number, comment: string) => {
      const result = await call("put", author.headers, { id, body: { rating, comment } });
      expect([200, 201]).toContain(result.status);
      return result.body.review.id as string;
    };

    // Author create.
    const reviewId = await submit(4, "First");
    expect(await comments()).toMatchObject([{ reviewId, rating: 4, comment: "First" }]);

    // Author edit. Backdated, so the advance does not depend on the clock's one-second precision.
    const past = new Date("2026-01-01T00:00:00Z");
    await getDb().update(schema.reviews).set({ createdAt: past, updatedAt: past });
    const [before] = await comments();
    await submit(4.5, "Second");
    const [after] = await comments();
    expect(after).toMatchObject({ reviewId, rating: 4.5, comment: "Second", createdAt: before!.createdAt });
    expect(Date.parse(after!.updatedAt)).toBeGreaterThan(Date.parse(before!.updatedAt));

    // Author self-delete.
    expect((await call("deleteMine", author.headers, { id })).status).toBe(200);
    expect(await comments()).toEqual([]);

    // Moderation never moves updatedAt.
    const second = await submit(5, "Third");
    const { updatedAt } = await row();
    const [published] = await comments();
    const moderate = async (operation: Operation, target: string, visible: boolean) => {
      expect((await call(operation, host.headers, { id: target })).status).toBe(200);
      expect(await comments()).toEqual(visible ? [published] : []);
      expect((await row()).updatedAt).toEqual(updatedAt);
    };
    await moderate("hide", second, false);
    await moderate("unhide", second, true);
    await moderate("hide", second, false);
    await moderate("clear", await hideIdOf(author.id), true);

    // Co-Host hard-delete.
    expect((await call("hardDelete", host.headers, { id: second })).status).toBe(200);
    expect(await comments()).toEqual([]);
  });
});

describe("global privacy headers and leakage", () => {
  it("holds on every operation, for success and failure", async () => {
    const id = await cocktail();

    // Refused without a credential: all ten.
    for (const operation of Object.keys(OPERATIONS) as Operation[]) {
      expect((await call(operation, {}, { id })).status).toBe(401);
    }

    // The two author writes: browser success, and Hard Ban 3 for a token.
    const author = await barGuest();
    const created = await call("put", author.headers, { id, body: { rating: 5, comment: "Great" } });
    expect(created.status).toBe(201);
    for (const operation of ["put", "deleteMine"] as const) {
      const refused = await call(operation, await bearer("admin"), { id, body: { rating: 5 } });
      expect([refused.status, refused.body.error.code]).toEqual([403, "API_TOKEN_ACTION_FORBIDDEN"]);
    }

    // The other eight: 2xx for a token.
    const reviewId = created.body.review.id as string;
    expect((await call("list", await bearer("read"), { id })).status).toBe(200);
    const succeed = async (operation: Operation, target: string, query = "") => {
      const result = await call(operation, await bearer("admin"), { id: target, query });
      expect([operation, result.status]).toEqual([operation, 200]);
      return result.body;
    };
    await succeed("hide", reviewId);
    // Token-hidden rows are what could leak the token id.
    expect((await succeed("queue", "")).items).toHaveLength(1);
    expect((await succeed("hides", "")).items).toHaveLength(1);
    expect((await call("list", author.headers, { id })).body.viewerReview.visibility).toBe("hidden");
    const exported = await getReviewsExportProjection();
    expect(exported.reviewHides).toMatchObject([{ hiddenByActorType: "api_token" }]);
    expectNoLeaks(JSON.stringify(exported));

    await succeed("unhide", reviewId);
    await succeed("hide", reviewId);
    await succeed("clear", await hideIdOf(author.id));
    await succeed("hardDelete", reviewId);
    await succeed("bulk", author.id, "?confirm=true");

    // A lesser scope is refused on all seven moderation operations.
    for (const operation of ["queue", "hides", "hide", "unhide", "clear", "hardDelete", "bulk"] as const) {
      expect((await call(operation, await bearer("read"), { id })).status).toBe(403);
    }
    expect((await call("deleteMine", author.headers, { id })).status).toBe(404);
    expect((await call("deleteMine", (await barGuest()).headers, { id: uuidv7() })).status).toBe(404);
  });
});

describe("CTR-005 OpenAPI contract", () => {
  // Every operation also lists these.
  const COMMON = [401, 403, 429, 500, 503, 504];
  const AUTHOR = "/api/v1/cocktails/{cocktailId}/reviews";
  const EXPECTED: [string, "get" | "put" | "post" | "delete", number[], number[]][] = [
    [AUTHOR, "get", [200], [400, 404, 422]],
    [`${AUTHOR}/me`, "put", [200, 201], [400, 404, 413, 415, 422]],
    [`${AUTHOR}/me`, "delete", [200], [400, 404]],
    ["/api/v1/moderation/reviews", "get", [200], [422]],
    ["/api/v1/moderation/hides", "get", [200], [422]],
    ["/api/v1/moderation/hides/{hideId}", "delete", [200], [400, 404]],
    ["/api/v1/reviews/{reviewId}/hide", "post", [200], [400, 404, 413, 415, 422]],
    ["/api/v1/reviews/{reviewId}/unhide", "post", [200], [400, 404]],
    ["/api/v1/reviews/{reviewId}", "delete", [200], [400, 404]],
    ["/api/v1/moderation/users/{userId}/reviews", "delete", [200], [400, 404, 409]],
  ];

  it("is served as OpenAPI 3.1.0 with all ten operations, their errors and their access rules", async () => {
    const response = await openApiRoute(
      new Request(`${ORIGIN}/api/v1/openapi.json`, { headers: await bearer("read") }),
    );
    expect(response.status).toBe(200);
    const document = await response.json();
    expect(document.openapi).toBe("3.1.0");

    const published = Object.entries<Record<string, unknown>>(document.paths)
      .filter(([path]) => /\/(reviews|moderation)(\/|$)/.test(path))
      .flatMap(([path, operations]) => Object.keys(operations).map((method) => `${method} ${path}`));
    expect(published.sort()).toEqual(EXPECTED.map(([path, method]) => `${method} ${path}`).sort());

    for (const [path, method, successes, errors] of EXPECTED) {
      const operation = document.paths[path][method];
      const statuses = [...successes, ...errors, ...COMMON].map(String).sort();
      expect([path, method, Object.keys(operation.responses).sort()]).toEqual([path, method, statuses]);
      for (const status of [...errors, ...COMMON]) {
        expect(operation.responses[status].content["application/json"].schema).toEqual({
          $ref: "#/components/schemas/ApiErrorEnvelope",
        });
      }

      if (!path.startsWith(AUTHOR)) {
        expect(operation.description).toContain("admin scope");
        expect(operation.security).toEqual([{ CoHostCookie: [] }, { BearerAuth: [] }]);
      } else if (method !== "get") {
        expect(operation.description).toContain("Hard Ban 3");
        expect(operation.description).toContain("API_TOKEN_ACTION_FORBIDDEN");
        expect(JSON.stringify(operation.security)).not.toContain("BearerAuth");
      }
    }
  });
});
