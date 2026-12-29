import { describe, expect, it, vi } from "vitest";

import {
  buildIdempotencyKey,
  ImportApiClient,
  type ImportApiClientOptions,
  ImportApiError,
  ImportAuthError,
  ImportConfigError,
  loadImportClientConfig,
  parseRetryAfterMs,
  redactImportSecrets,
  TokenBucketPacer,
} from "../../scripts/catalog-import/api-client";

const TOKEN = "hb_tok_abcd1234_synthetic-secret_value";
const ORIGIN = "https://bar.example.com";

const virtualClock = () => {
  let time = 0;
  const sleeps: number[] = [];
  return {
    sleeps,
    now: () => time,
    sleep: async (ms: number) => {
      sleeps.push(ms);
      time += ms;
    },
  };
};

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers });

const envelope = (status: number, code: string, message = "nope", headers: Record<string, string> = {}) =>
  json(status, { error: { code, message, retryable: false, requestId: "req-1", details: null } }, headers);

type Reply = Response | Error;

function setup(replies: Reply[] | ((url: string) => Reply), options: ImportApiClientOptions = {}) {
  const calls: { url: string; init: RequestInit; headers: Record<string, string> }[] = [];
  const clock = virtualClock();
  const fetchImpl = vi.fn(async (input: string | URL | Request, init: RequestInit = {}) => {
    calls.push({ url: String(input), init, headers: init.headers as Record<string, string> });
    const reply = typeof replies === "function" ? replies(String(input)) : replies.shift();
    if (!reply) throw new Error("unexpected request");
    if (reply instanceof Error) throw reply;
    return reply;
  });
  const client = new ImportApiClient({ origin: ORIGIN, token: TOKEN }, { fetch: fetchImpl, ...clock, ...options });
  return { client, calls, clock };
}

const caught = async (promise: Promise<unknown>): Promise<ImportApiError> => {
  const error = await promise.then(
    () => null,
    (reason: unknown) => reason,
  );
  expect(error).toBeInstanceOf(ImportApiError);
  return error as ImportApiError;
};

const expectNoSecrets = (error: unknown) => {
  const seen = `${String(error)} ${JSON.stringify(error)} ${(error as Error).stack}`;
  expect(seen).not.toContain("synthetic-secret");
  expect(seen).not.toContain("bar.example.com");
};

describe("loadImportClientConfig", () => {
  it("prefers HOME_BAR_ORIGIN, falls back to APP_ORIGIN and strips the slash", () => {
    const base = { HOME_BAR_API_TOKEN: TOKEN, APP_ORIGIN: "https://app.example.com/" };
    expect(loadImportClientConfig({ ...base, HOME_BAR_ORIGIN: `${ORIGIN}/` }).origin).toBe(ORIGIN);
    expect(loadImportClientConfig({ ...base, HOME_BAR_ORIGIN: "  " }).origin).toBe("https://app.example.com");
    expect(loadImportClientConfig(base).token).toBe(TOKEN);
  });

  it.each(["http://localhost:3000", "http://127.0.0.1:3000", "http://[::1]:3000"])("allows loopback %s", (origin) => {
    expect(loadImportClientConfig({ HOME_BAR_ORIGIN: origin, HOME_BAR_API_TOKEN: TOKEN }).origin).toBe(origin);
  });

  it.each([
    "http://bar.example.com",
    "https://user:pw@bar.example.com",
    "https://bar.example.com/path",
    "https://bar.example.com/?q=1",
    "https://bar.example.com/#x",
    "https://bar.example.com?",
    "ftp://bar.example.com",
    "not a url bar.example.com",
  ])("rejects origin %s without echoing it", (origin) => {
    let error: unknown;
    try {
      loadImportClientConfig({ HOME_BAR_ORIGIN: origin, HOME_BAR_API_TOKEN: TOKEN });
    } catch (reason) {
      error = reason;
    }
    expect(error).toBeInstanceOf(ImportConfigError);
    expectNoSecrets(error);
  });

  it.each([undefined, "", "other_token", "hb_tok_", `${TOKEN} `, `${TOKEN}\n`])("rejects token %j", (token) => {
    expect(() => loadImportClientConfig({ HOME_BAR_ORIGIN: ORIGIN, HOME_BAR_API_TOKEN: token })).toThrow(
      ImportConfigError,
    );
  });

  it("requires an origin", () => {
    expect(() => loadImportClientConfig({ HOME_BAR_API_TOKEN: TOKEN })).toThrow(ImportConfigError);
  });
});

describe("redactImportSecrets", () => {
  it("removes the token, any other token, the origin and the host", () => {
    const text = `${TOKEN} hb_tok_other-1 ${ORIGIN}/api ENOTFOUND BAR.example.com`;
    expect(redactImportSecrets(text, { token: TOKEN, origin: ORIGIN })).toBe(
      "[REDACTED] [REDACTED] [REDACTED]/api ENOTFOUND [REDACTED]",
    );
  });

  it("removes an unbracketed IPv6 loopback address", () => {
    expect(redactImportSecrets("ECONNREFUSED ::1:3000", { origin: "http://[::1]:3000" })).not.toContain("::1");
  });
});

describe("buildIdempotencyKey", () => {
  const input = { method: "POST", path: "/api/v1/ingredients", payload: "{}" };

  it("is deterministic, printable and bounded", () => {
    const key = buildIdempotencyKey("a".repeat(40), input);
    expect(key).toBe(buildIdempotencyKey("a".repeat(40), { ...input }));
    expect(key).toMatch(/^imp-v1-a{40}-[A-Za-z0-9_-]{43}$/);
    expect(key).toMatch(/^[\x21-\x7e]{1,128}$/);
  });

  it("changes with the scope, method, path or payload", () => {
    const keys = [
      buildIdempotencyKey("ingredient", input),
      buildIdempotencyKey("bottle", input),
      buildIdempotencyKey("ingredient", { ...input, method: "PUT" }),
      buildIdempotencyKey("ingredient", { ...input, path: "/api/v1/cocktails" }),
      buildIdempotencyKey("ingredient", { ...input, payload: new Uint8Array([1]) }),
    ];
    expect(new Set(keys).size).toBe(keys.length);
  });

  it("rejects a scope that is not header-safe", () => {
    expect(() => buildIdempotencyKey("a b", input)).toThrow();
  });
});

describe("TokenBucketPacer", () => {
  it.each([
    ["read", 30, 500],
    ["write", 10, 2_000],
    ["photo", 10, 6_000],
  ] as const)("paces %s after its burst", async (kind, burst, interval) => {
    const clock = virtualClock();
    const pacer = new TokenBucketPacer(clock);
    for (let i = 0; i < burst; i += 1) await pacer.acquire(kind);
    expect(clock.sleeps).toEqual([]);
    for (let i = 0; i < 3; i += 1) await pacer.acquire(kind);
    expect(clock.sleeps).toEqual([interval, interval, interval]);
  });

  it("serves concurrent callers one interval apart", async () => {
    const clock = virtualClock();
    const pacer = new TokenBucketPacer(clock);
    await Promise.all(Array.from({ length: 13 }, () => pacer.acquire("write")));
    expect(clock.now()).toBe(6_000);
  });

  it("lowers its count to the server's, ignoring a one-token difference", async () => {
    const clock = virtualClock();
    const pacer = new TokenBucketPacer(clock);
    pacer.observeRemaining("write", 9);
    for (let i = 0; i < 10; i += 1) await pacer.acquire("write");
    expect(clock.sleeps).toEqual([]);

    const drained = new TokenBucketPacer(clock);
    drained.observeRemaining("write", 0);
    await drained.acquire("write");
    expect(clock.sleeps).toEqual([2_000]);
  });
});

describe("parseRetryAfterMs", () => {
  const now = Date.parse("2026-01-01T00:00:00Z");

  it.each([
    ["5", 5_000],
    ["1.5", 1_500],
    ["0", 1_000],
    ["9999", 120_000],
    [new Date(now + 30_000).toUTCString(), 30_000],
    [new Date(now - 30_000).toUTCString(), 1_000],
    ["-5", null],
    ["soon", null],
    [null, null],
  ])("parses %j", (header, expected) => {
    expect(parseRetryAfterMs(header, now)).toBe(expected);
  });
});

describe("ImportApiClient requests", () => {
  it("sends auth, refuses redirects and sends canonical JSON with a stable key", async () => {
    const { client, calls } = setup(() => json(201, { id: "ing-1" }));
    await client.createIngredient({ name: "Gin", category: "spirit" });
    await client.createIngredient({ category: "spirit", name: "Gin" });
    await client.createIngredient({ name: "Rum", category: "spirit" });

    const [first, reordered, changed] = calls;
    expect(first!.url).toBe(`${ORIGIN}/api/v1/ingredients`);
    expect(first!.init).toMatchObject({ method: "POST", redirect: "manual", body: `{"category":"spirit","name":"Gin"}` });
    expect(first!.headers).toMatchObject({
      Authorization: `Bearer ${TOKEN}`,
      Accept: "application/json",
      "Content-Type": "application/json",
    });
    expect(reordered!.headers["Idempotency-Key"]).toBe(first!.headers["Idempotency-Key"]);
    expect(changed!.headers["Idempotency-Key"]).not.toBe(first!.headers["Idempotency-Key"]);
  });

  it("uses an explicit Idempotency-Key when given", async () => {
    const { client, calls } = setup([json(201, {})]);
    await client.createBottle("ing-1", { brandName: "Example" }, "my-key");
    expect(calls[0]!.headers["Idempotency-Key"]).toBe("my-key");
  });

  it("maps every method to its route", async () => {
    const { client, calls } = setup(() => json(200, {}));
    const recipe = { name: "Sour", preparationSteps: ["Shake."], recipeItems: [] };
    await client.getCocktailDetail("c1");
    await client.createCocktail(recipe);
    await client.replaceCocktail("c1", recipe);
    await client.patchIngredient("i1", { name: "Gin" });
    await client.setIngredientStock("i1", true);
    await client.createBottle("i1", { brandName: "Example" });
    await client.patchBottle("b1", { note: null });
    await client.setBottleStock("b1", false);
    await client.patchCocktailPhoto("c1", "p1", { isHero: true });
    await client.reorderCocktailPhotos("c1", ["p2", "p1"]);

    expect(calls.map((call) => `${call.init.method} ${call.url.slice(ORIGIN.length)}`)).toEqual([
      "GET /api/v1/cocktails/c1",
      "POST /api/v1/cocktails",
      "PUT /api/v1/cocktails/c1",
      "PATCH /api/v1/ingredients/i1",
      "PUT /api/v1/ingredients/i1/stock",
      "POST /api/v1/ingredients/i1/bottles",
      "PATCH /api/v1/bottles/b1",
      "PUT /api/v1/bottles/b1/stock",
      "PATCH /api/v1/cocktails/c1/photos/p1",
      "PUT /api/v1/cocktails/c1/photos/order",
    ]);
    expect(calls[9]!.init.body).toBe(`{"photoIds":["p2","p1"]}`);
    expect(calls[0]!.headers).not.toHaveProperty("Content-Type");
  });

  it("rejects an id that would change the route", async () => {
    const { client, calls } = setup([]);
    await expect(client.getCocktailDetail("..")).rejects.toThrow("Invalid resource id");
    expect(calls).toHaveLength(0);
  });

  it("uploads a photo as multipart with a key over the bytes and metadata", async () => {
    const { client, calls } = setup(() => json(201, { id: "p1" }));
    const photo = { fileBytes: new Uint8Array([1, 2, 3]), filename: "sour.jpg", mimeType: "image/jpeg" };
    await client.uploadCocktailPhoto("c1", { ...photo, isHero: false, displayOrder: 0, altText: "A sour" });
    await client.uploadCocktailPhoto("c1", { ...photo, isHero: false, displayOrder: 0, altText: "A sour" });
    await client.uploadCocktailPhoto("c1", { ...photo, fileBytes: new Uint8Array([9]), altText: null });

    expect([calls[0]!.init.method, calls[0]!.url]).toEqual(["POST", `${ORIGIN}/api/v1/cocktails/c1/photos`]);
    const form = calls[0]!.init.body as FormData;
    expect(form.get("isHero")).toBe("false");
    expect(form.get("displayOrder")).toBe("0");
    expect(form.get("altText")).toBe("A sour");
    const file = form.get("file") as File;
    expect([file.name, file.type, file.size]).toEqual(["sour.jpg", "image/jpeg", 3]);
    expect([...(calls[2]!.init.body as FormData).keys()]).toEqual(["file"]);
    expect(calls[0]!.headers).not.toHaveProperty("Content-Type");
    const keys = calls.map((call) => call.headers["Idempotency-Key"]);
    expect(keys[1]).toBe(keys[0]);
    expect(keys[2]).not.toBe(keys[0]);
  });

  it("gives uploads the server treats as identical the same key", async () => {
    const { client, calls } = setup(() => json(201, {}));
    const photo = { fileBytes: new Uint8Array([1]), filename: "a.jpg", mimeType: "image/jpeg" };
    await client.uploadCocktailPhoto("c1", photo);
    await client.uploadCocktailPhoto("c1", { ...photo, isHero: false, altText: "  " });
    await client.uploadCocktailPhoto("c1", { ...photo, altText: "A sour" });
    await client.uploadCocktailPhoto("c1", { ...photo, altText: " A sour " });

    const keys = calls.map((call) => call.headers["Idempotency-Key"]);
    expect(keys[1]).toBe(keys[0]);
    expect(keys[3]).toBe(keys[2]);
    expect(keys[2]).not.toBe(keys[0]);
  });

  it("slows the next write when the server reports none remaining", async () => {
    const { client, clock } = setup([json(200, {}, { "X-RateLimit-Remaining": "0" }), json(200, {})]);
    await client.setBottleStock("b1", true);
    expect(clock.sleeps).toEqual([]);
    await client.setBottleStock("b1", false);
    expect(clock.sleeps).toEqual([2_000]);
  });

  it("paces uploads with the photo bucket and photo edits with the write bucket", async () => {
    const { client, clock } = setup(() => json(200, {}));
    const photo = { fileBytes: new Uint8Array([1]), filename: "a.jpg", mimeType: "image/jpeg" };
    for (let i = 0; i < 10; i += 1) await client.uploadCocktailPhoto("c1", photo);
    await client.patchCocktailPhoto("c1", "p1", { isHero: true });
    expect(clock.sleeps).toEqual([]);
    await client.uploadCocktailPhoto("c1", photo);
    expect(clock.sleeps).toEqual([6_000]);
  });
});

describe("pagination", () => {
  const page = (items: unknown[], hasMore: boolean) =>
    json(200, { items, pagination: { limit: 100, offset: 0, total: 3, hasMore } });

  it("follows offset until hasMore is false", async () => {
    const { client, calls } = setup([page([1, 2], true), page([3], false)]);
    await expect(client.listAllIngredients()).resolves.toEqual([1, 2, 3]);
    expect(calls.map((call) => call.url)).toEqual([
      `${ORIGIN}/api/v1/ingredients?includeBottles=true&limit=100&offset=0`,
      `${ORIGIN}/api/v1/ingredients?includeBottles=true&limit=100&offset=2`,
    ]);
  });

  it("uses the bottle and cocktail queries and stops at an empty page", async () => {
    const { client, calls } = setup([page([], true), page([], false)]);
    await client.listAllBottles();
    await client.listAllCocktails();
    expect(calls.map((call) => call.url.slice(ORIGIN.length))).toEqual([
      "/api/v1/bottles?limit=100&offset=0",
      "/api/v1/cocktails?makeableOnly=false&limit=100&offset=0",
    ]);
  });

  it("gives up after maxPages", async () => {
    const { client, calls } = setup(() => page([1], true), { maxPages: 3 });
    expect((await caught(client.listAllBottles())).code).toBe("PAGINATION_LIMIT");
    expect(calls).toHaveLength(3);
  });

  it("rejects a body that is not a page", async () => {
    const { client } = setup([json(200, { items: [] })]);
    expect((await caught(client.listAllBottles())).code).toBe("INVALID_RESPONSE");
  });
});

describe("retries and errors", () => {
  it.each([401, 403])("fails fast on %i", async (status) => {
    const { client, calls, clock } = setup([envelope(status, "API_TOKEN_REVOKED", `bad ${TOKEN} at ${ORIGIN}`)]);
    const error = await caught(client.listAllBottles());
    expect(error).toBeInstanceOf(ImportAuthError);
    expect(error).toMatchObject({ status, code: "API_TOKEN_REVOKED", requestId: "req-1" });
    expect(calls).toHaveLength(1);
    expect(clock.sleeps).toEqual([]);
    expectNoSecrets(error);
  });

  it.each([400, 404, 409, 413, 415, 422, 500])("does not retry %i", async (status) => {
    const { client, calls } = setup([envelope(status, "SOME_CODE")]);
    expect((await caught(client.getCocktailDetail("c1"))).status).toBe(status);
    expect(calls).toHaveLength(1);
  });

  it("honors Retry-After and resends the same Idempotency-Key", async () => {
    const { client, calls, clock } = setup([
      envelope(429, "RATE_LIMITED", "slow", { "Retry-After": "7" }),
      envelope(503, "SERVICE_UNAVAILABLE", "busy", { "Retry-After": "5" }),
      json(201, { id: "i1" }),
    ]);
    await expect(client.createIngredient({ name: "Gin", category: "spirit" })).resolves.toEqual({ id: "i1" });
    expect(clock.sleeps).toEqual([7_000, 5_000]);
    expect(new Set(calls.map((call) => call.headers["Idempotency-Key"])).size).toBe(1);
  });

  it("backs off exponentially and stops after maxRetries", async () => {
    const { client, calls, clock } = setup(() => envelope(504, "GATEWAY_TIMEOUT"));
    expect((await caught(client.listAllBottles())).status).toBe(504);
    expect(calls).toHaveLength(6);
    expect(clock.sleeps).toEqual([1_000, 2_000, 4_000, 8_000, 16_000]);
  });

  it("retries network errors, then reports them redacted", async () => {
    const failure = () => new TypeError(`fetch failed: ENOTFOUND bar.example.com ${TOKEN}`);
    const recovered = setup([failure(), json(200, { id: "c1" })]);
    await expect(recovered.client.getCocktailDetail("c1")).resolves.toEqual({ id: "c1" });

    const { client, calls } = setup(failure, { maxRetries: 2 });
    const error = await caught(client.getCocktailDetail("c1"));
    expect(error).toMatchObject({ status: 0, code: "NETWORK_ERROR", retryable: true });
    expect(error.cause).toBeUndefined();
    expect(calls).toHaveLength(3);
    expectNoSecrets(error);
  });

  it("names the cause's code in a network error, without the cause", async () => {
    const cause = Object.assign(new Error("getaddrinfo ENOTFOUND bar.example.com"), { code: "ENOTFOUND" });
    const { client } = setup(() => new TypeError("fetch failed", { cause }), { maxRetries: 0 });
    const error = await caught(client.getCocktailDetail("c1"));
    expect(error.message).toContain("fetch failed (ENOTFOUND)");
    expect(error.cause).toBeUndefined();
    expectNoSecrets(error);
  });

  it("aborts a hung request after the timeout", async () => {
    const hang = vi.fn(
      (_url: unknown, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init!.signal!.addEventListener("abort", () => reject(init!.signal!.reason as Error));
        }),
    );
    const { client } = setup([], { fetch: hang, timeoutMs: 5, maxRetries: 1 });
    const error = await caught(client.getCocktailDetail("c1"));
    expect(error.message).toContain("timed out after 5ms");
    expect(hang).toHaveBeenCalledTimes(2);
  });

  it("refuses a redirect without following or retrying", async () => {
    const { client, calls } = setup([
      new Response(null, { status: 307, headers: { Location: "https://other.example.com" } }),
    ]);
    expect((await caught(client.listAllBottles())).code).toBe("REDIRECT_REFUSED");
    expect(calls).toHaveLength(1);
  });

  it("survives a non-JSON error page and a non-JSON success body", async () => {
    const { client } = setup([
      new Response(`<html>${TOKEN}</html>`, { status: 500 }),
      new Response("<html></html>", { status: 200 }),
    ]);
    const error = await caught(client.getCocktailDetail("c1"));
    expect(error).toMatchObject({ status: 500, code: "HTTP_500", requestId: null, details: null });
    expectNoSecrets(error);
    expect((await caught(client.getCocktailDetail("c1"))).code).toBe("INVALID_RESPONSE");
  });

  it("redacts error details", async () => {
    const details = { fields: [`${ORIGIN} ${TOKEN}`] };
    const { client } = setup([
      json(422, { error: { code: "VALIDATION_ERROR", message: "bad", retryable: false, requestId: "r", details } }),
    ]);
    const error = await caught(client.getCocktailDetail("c1"));
    expect(error.details).toEqual({ fields: ["[REDACTED] [REDACTED]"] });
    expectNoSecrets(error);
  });

  it("redacts nested details when the host matches a JSON escape letter", async () => {
    // Serialized, the newline before "as" reads as the host "nas".
    const details = { "nas key": ["line\nas", { at: "https://nas/api", count: 2, none: null }] };
    const reply = json(422, { error: { code: "VALIDATION_ERROR", message: "bad", details } });
    const client = new ImportApiClient({ origin: "https://nas", token: TOKEN }, { fetch: async () => reply });
    const error = await caught(client.getCocktailDetail("c1"));
    expect(error).toMatchObject({ status: 422, code: "VALIDATION_ERROR" });
    expect(error.details).toEqual({
      "[REDACTED] key": ["line\nas", { at: "[REDACTED]/api", count: 2, none: null }],
    });
  });

  it("keeps the token and origin out of a serialized client", () => {
    const { client } = setup([]);
    expect(JSON.stringify(client)).not.toContain("synthetic-secret");
    expect(JSON.stringify(client)).not.toContain("bar.example.com");
  });
});
