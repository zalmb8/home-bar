import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type * as Origin from "@/components/catalog/catalog-origin";

const PATH = "/cocktails/a";
let origin: typeof Origin;
let page: EventTarget & { history: { state: unknown; replaceState: (state: unknown) => void }; navigation?: unknown };

/** `urls` is the same-origin run of history entries, the last one current. */
const entries = (...urls: (string | null)[]) => ({
  currentEntry: { index: urls.length - 1 },
  entries: () => urls.map((url) => ({ url })),
});

beforeEach(async () => {
  vi.resetModules();
  page = Object.assign(new EventTarget(), {
    history: {
      state: { __NA: true } as unknown,
      replaceState(state: unknown) {
        this.state = state;
      },
    },
  });
  vi.stubGlobal("window", page);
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
    expect(origin.previousEntryIsCatalog()).toBe(expected);
  });

  it("is false with nothing behind, whatever a card tap recorded", () => {
    origin.markCardTap(PATH);
    origin.recordArrival(PATH);
    page.navigation = entries(`https://bar.example${PATH}`);
    expect(origin.previousEntryIsCatalog()).toBe(false);
  });
});

describe("without the Navigation API", () => {
  const arrive = () => {
    origin.markCardTap(PATH);
    origin.recordArrival(PATH);
  };

  it("marks the entry a card tap opened, keeping the router's state, and survives a remount", () => {
    arrive();
    origin.recordArrival(PATH);
    expect(page.history.state).toEqual({ __NA: true, hbFromCatalog: true });
    expect(origin.previousEntryIsCatalog()).toBe(true);
  });

  it("is false for a visit with no card tap", () => {
    origin.recordArrival(PATH);
    expect(origin.previousEntryIsCatalog()).toBe(false);
  });

  it("is false on another entry for the same Cocktail", () => {
    arrive();
    page.history.state = { __NA: true };
    expect(origin.previousEntryIsCatalog()).toBe(false);
  });

  it("drops a tap that opened another page", () => {
    origin.markCardTap(PATH);
    origin.recordArrival("/cocktails/b");
    origin.recordArrival(PATH);
    expect(origin.previousEntryIsCatalog()).toBe(false);
  });

  it("forgets a tap that Back or Forward cancelled", () => {
    origin.markCardTap(PATH);
    page.dispatchEvent(new Event("popstate"));
    origin.recordArrival(PATH);
    expect(origin.previousEntryIsCatalog()).toBe(false);
  });

  it.each([null, "text"])("marks an entry whose state is %j", (state) => {
    page.history.state = state;
    expect(origin.previousEntryIsCatalog()).toBe(false);
    arrive();
    expect(origin.previousEntryIsCatalog()).toBe(true);
  });

  it("is false, without throwing, when the state cannot be replaced", () => {
    page.history.replaceState = () => {
      throw new DOMException("too many calls", "SecurityError");
    };
    expect(arrive).not.toThrow();
    expect(origin.previousEntryIsCatalog()).toBe(false);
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
