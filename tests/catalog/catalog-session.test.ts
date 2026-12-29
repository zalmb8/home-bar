import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { safeReturnTo, signOutGuest } from "@/components/catalog/CatalogSession";

const draft = "hb_draft:review:abc";
let assign: ReturnType<typeof vi.fn>;

function fakeStorage() {
  const storage: Record<string, unknown> = {};
  Object.defineProperties(storage, {
    removeItem: { value: (key: string) => void delete storage[key] },
  });
  storage[draft] = "{}";
  return storage;
}

const respond = (status: number, body: unknown) => {
  const fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify(body), { status }));
  vi.stubGlobal("fetch", fetch);
  return fetch;
};

beforeEach(() => {
  assign = vi.fn();
  vi.stubGlobal("location", { assign });
  vi.stubGlobal("sessionStorage", fakeStorage());
});
afterEach(() => vi.unstubAllGlobals());

describe("safeReturnTo", () => {
  it.each(["/", "/cocktails/abc", "/?all=1&q=gin"])("keeps the path %s", (path) => {
    expect(safeReturnTo(path)).toBe(path);
  });

  it.each(["", "cocktails", "//evil.example", "/\\evil.example", "/\t/evil.example", "https://evil.example", "javascript:x"])(
    "replaces %j with the catalog",
    (path) => expect(safeReturnTo(path)).toBe("/"),
  );
});

describe("Guest sign-out", () => {
  it("keeps the Guest Pass, sweeps drafts and reloads the current page", async () => {
    const fetch = respond(200, { loggedOut: true });
    expect(await signOutGuest("/cocktails/abc")).toBeNull();
    expect(fetch.mock.calls[0]![0]).toBe("/api/v1/auth/logout");
    expect(fetch.mock.calls[0]![1].body).toBe('{"clearGuestPass":false}');
    expect(Object.keys(sessionStorage)).toEqual([]);
    expect(assign).toHaveBeenCalledWith("/cocktails/abc");
  });

  it("treats a session that is already gone as signed out", async () => {
    respond(401, { error: { code: "AUTH_REQUIRED" } });
    expect(await signOutGuest("//evil.example")).toBeNull();
    expect(Object.keys(sessionStorage)).toEqual([]);
    expect(assign).toHaveBeenCalledWith("/");
  });

  it("reports a failure and leaves the drafts and page alone", async () => {
    respond(500, { error: { code: "INTERNAL_ERROR" } });
    expect(await signOutGuest("/")).toBe("Sign out failed. Something went wrong. Please try again.");
    expect(Object.keys(sessionStorage)).toEqual([draft]);
    expect(assign).not.toHaveBeenCalled();
  });
});
