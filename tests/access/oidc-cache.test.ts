// Discovery and JWKS caching: request coalescing and the bounded stale fallback (#50).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { getDiscovery, keySetFor, resetOidcCachesForTest } from "@/modules/access/oidc";

const JWKS_URL = "https://provider.example/certs";
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

const discovery = (host: string) => ({
  authorization_endpoint: `https://${host}/authorize`,
  token_endpoint: `https://${host}/token`,
  jwks_uri: `https://${host}/certs`,
});
const jwks = (kid: string) => ({ keys: [{ kty: "RSA", kid }] });

const resources: Array<{ name: string; load: () => Promise<unknown>; first: object; second: object }> = [
  {
    name: "discovery",
    load: () => getDiscovery(),
    first: discovery("one.example"),
    second: discovery("two.example"),
  },
  { name: "JWKS", load: () => keySetFor(JWKS_URL, undefined), first: jwks("one"), second: jwks("two") },
];

const reply = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "cache-control": "max-age=3600" } });

const fetchMock = vi.fn<typeof fetch>();
const serve = (body: unknown) => fetchMock.mockImplementation(async () => reply(body));
const outages: Array<[string, () => Promise<Response>]> = [
  ["a network failure", () => Promise.reject(new TypeError("fetch failed"))],
  ["a timeout", () => Promise.reject(new DOMException("timed out", "TimeoutError"))],
  ["a 503", async () => reply({}, 503)],
  ["an invalid payload", async () => reply({ unexpected: true })],
];

const startedAt = new Date("2030-01-01T00:00:00Z").getTime();
const at = (offsetMs: number) => vi.setSystemTime(startedAt + offsetMs);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: startedAt });
  vi.stubGlobal("fetch", fetchMock);
  vi.spyOn(console, "warn").mockImplementation(() => {});
  resetOidcCachesForTest();
  fetchMock.mockReset();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe.each(resources)("OIDC $name cache", ({ load, first, second }) => {
  const concurrently = () => Promise.allSettled(Array.from({ length: 5 }, load));

  it("shares one request between concurrent callers, cold and after expiry", async () => {
    serve(first);
    expect(await Promise.all([load(), load(), load()])).toEqual([first, first, first]);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    at(HOUR_MS);
    serve(second);
    expect(await Promise.all([load(), load(), load()])).toEqual([second, second, second]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("releases a failed request so the next caller tries again", async () => {
    fetchMock.mockImplementation(async () => reply({}, 404));
    expect((await concurrently()).map((result) => result.status)).toEqual(Array(5).fill("rejected"));
    expect(fetchMock).toHaveBeenCalledTimes(1);

    serve(first);
    expect(await load()).toEqual(first);
  });

  it.each(outages)("serves the expired entry through %s, then recovers", async (_label, outage) => {
    serve(first);
    await load();

    at(HOUR_MS + DAY_MS - 1);
    fetchMock.mockImplementation(outage);
    expect(await load()).toEqual(first);
    // Exact keys, so no URL or secret can slip into the log.
    expect(vi.mocked(console.warn).mock.calls.map(([line]) => JSON.parse(line as string))).toStrictEqual([
      { level: "warn", event: "oidc_stale_metadata_used", reason: expect.stringMatching(/^(discovery|jwks)_[a-z0-9_]+$/) },
    ]);

    serve(second);
    expect(await load()).toEqual(second);
    const calls = fetchMock.mock.calls.length;
    expect(await load()).toEqual(second);
    expect(fetchMock).toHaveBeenCalledTimes(calls);
  });

  it("fails closed at the stale cap, which serving stale does not extend", async () => {
    serve(first);
    await load();

    fetchMock.mockImplementation(async () => reply({}, 503));
    at(HOUR_MS + DAY_MS - 1);
    expect(await load()).toEqual(first);

    at(HOUR_MS + DAY_MS);
    await expect(load()).rejects.toMatchObject({ notice: "unavailable" });
  });

  it("aborts a body that stalls after the headers, then lets the next caller try again", async () => {
    const controllers: AbortController[] = [];
    vi.spyOn(AbortSignal, "timeout").mockImplementation(() => {
      const controller = new AbortController();
      controllers.push(controller);
      return controller.signal;
    });
    // A body that never ends and ignores the request's signal, so only the reader can give up on it.
    const cancelled = vi.fn();
    fetchMock.mockImplementation(async () => new Response(new ReadableStream({ cancel: cancelled })));

    const pending = expect(load()).rejects.toMatchObject({ notice: "unavailable" });
    for (const attempt of [0, 1]) {
      await vi.waitFor(() => expect(controllers).toHaveLength(attempt + 1));
      controllers[attempt]!.abort(new DOMException("timed out", "TimeoutError"));
    }
    await pending;
    expect(cancelled).toHaveBeenCalledTimes(2);

    serve(first);
    expect(await load()).toEqual(first);
  });

  it("refuses an oversized body", async () => {
    serve({ ...first, padding: "x".repeat(1_048_576) });
    await expect(load()).rejects.toMatchObject({ notice: "unavailable" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("keeps sharing the newer request when one from before a reset settles", async () => {
    const release: Array<() => void> = [];
    fetchMock.mockImplementation(() => new Promise((resolve) => release.push(() => resolve(reply(first)))));

    const old = load();
    resetOidcCachesForTest();
    const newer = load();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    release[0]!();
    await old;
    // The old reply filled the cache, so step past its expiry to need a request again.
    at(HOUR_MS);
    const next = load();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    release[1]!();
    expect(await Promise.all([newer, next])).toEqual([first, first]);
  });

  it("fails closed with nothing cached", async () => {
    fetchMock.mockImplementation(async () => reply({}, 503));
    await expect(load()).rejects.toMatchObject({ notice: "unavailable" });
    expect(console.warn).not.toHaveBeenCalled();
  });
});

describe("OIDC JWKS forced refresh", () => {
  it("never serves one URL's stale keys for another", async () => {
    serve(jwks("one"));
    await keySetFor(JWKS_URL, "one");

    fetchMock.mockImplementation(async () => reply({}, 503));
    await expect(keySetFor("https://other.example/certs", "one")).rejects.toMatchObject({ reason: "jwks_http_503" });
  });

  it("reports unavailability for an unknown kid while only expired keys are held", async () => {
    serve(jwks("one"));
    await keySetFor(JWKS_URL, "one");

    at(HOUR_MS);
    fetchMock.mockClear();
    fetchMock.mockImplementation(async () => reply({}, 503));
    for (const call of [1, 2]) {
      await expect(keySetFor(JWKS_URL, "two")).rejects.toMatchObject({
        notice: "unavailable",
        reason: "jwks_stale_unknown_kid",
      });
      // One refresh with its retry per call, and no forced refresh on top.
      expect(fetchMock).toHaveBeenCalledTimes(call * 2);
    }
  });


  it("shares one request between concurrent unknown-kid callers", async () => {
    serve(jwks("one"));
    await keySetFor(JWKS_URL, "one");

    serve(jwks("two"));
    const sets = await Promise.all([keySetFor(JWKS_URL, "two"), keySetFor(JWKS_URL, "two")]);
    expect(sets).toEqual([jwks("two"), jwks("two")]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("does not answer an unknown kid from the cache when the refresh fails", async () => {
    serve(jwks("one"));
    await keySetFor(JWKS_URL, "one");

    fetchMock.mockImplementation(async () => reply({}, 503));
    await expect(keySetFor(JWKS_URL, "two")).rejects.toMatchObject({ reason: "jwks_http_503" });
  });
});
