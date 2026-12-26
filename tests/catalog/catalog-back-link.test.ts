import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type * as Origin from "@/components/catalog/catalog-origin";

const PATH = "/cocktails/a";
let origin: typeof Origin;
let stored: Map<string, string>;
let page: { history: { length: number }; navigation?: unknown };

/** `urls` is the same-origin run of history entries, the last one current. */
const entries = (...urls: (string | null)[]) => ({
  currentEntry: { index: urls.length - 1 },
  entries: () => urls.map((url) => ({ url })),
});

beforeEach(async () => {
  vi.resetModules();
  stored = new Map();
  page = { history: { length: 2 } };
  vi.stubGlobal("window", page);
  vi.stubGlobal("sessionStorage", {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => stored.set(key, value),
  });
  origin = await import("@/components/catalog/catalog-origin");
});

afterEach(() => vi.unstubAllGlobals());

describe("with the Navigation API", () => {
  it.each([
    [true, "https://bar.example/"],
    [true, "https://bar.example/?makeableOnly=false&sort=-rating"],
    [false, "https://bar.example/gate"],
    [false, "https://bar.example/cocktails/b"],
    [false, null],
  ])("answers %s when the previous entry is %s", (expected, previous) => {
    page.navigation = entries(previous, `https://bar.example${PATH}`);
    expect(origin.previousEntryIsCatalog(PATH)).toBe(expected);
  });

  it("is false with nothing behind, whatever a card tap recorded", () => {
    origin.markCardTap(PATH);
    origin.recordArrival(PATH);
    page.navigation = entries(`https://bar.example${PATH}`);
    expect(origin.previousEntryIsCatalog(PATH)).toBe(false);
  });
});

describe("without the Navigation API", () => {
  const arrive = () => {
    origin.markCardTap(PATH);
    origin.recordArrival(PATH);
  };

  it("is true for the history entry a card tap opened, and after a remount", () => {
    arrive();
    origin.recordArrival(PATH);
    expect(origin.previousEntryIsCatalog(PATH)).toBe(true);
  });

  it("is false for a visit with no card tap", () => {
    origin.recordArrival(PATH);
    expect(origin.previousEntryIsCatalog(PATH)).toBe(false);
  });

  it("is false once the history has grown, as after a sign-in round trip", () => {
    arrive();
    page.history.length = 3;
    expect(origin.previousEntryIsCatalog(PATH)).toBe(false);
  });

  it("drops a tap that opened another page", () => {
    origin.markCardTap(PATH);
    origin.recordArrival("/cocktails/b");
    origin.recordArrival(PATH);
    expect(origin.previousEntryIsCatalog(PATH)).toBe(false);
  });

  it("is false, without throwing, when storage is blocked", () => {
    const blocked = () => {
      throw new DOMException("blocked", "SecurityError");
    };
    vi.stubGlobal("sessionStorage", { getItem: blocked, setItem: blocked });
    expect(arrive).not.toThrow();
    expect(origin.previousEntryIsCatalog(PATH)).toBe(false);
  });
});

describe("isPlainClick", () => {
  const plain = { button: 0, metaKey: false, ctrlKey: false, shiftKey: false, altKey: false };

  it("accepts only an unmodified left click", () => {
    expect(origin.isPlainClick(plain)).toBe(true);
    for (const change of [{ button: 1 }, { metaKey: true }, { ctrlKey: true }, { shiftKey: true }, { altKey: true }]) {
      expect(origin.isPlainClick({ ...plain, ...change })).toBe(false);
    }
  });
});
