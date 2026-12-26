import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  clearAllCatalogDrafts,
  clearDraft,
  draftKeys,
  listDraftKeys,
  readDraft,
  readDraftMeta,
  writeDraft,
} from "@/components/catalog/admin/draft-storage";
import { clearDrafts, registerDraftCleanup } from "@/components/shell/AppHeader";

/** `Object.keys(sessionStorage)` lists the stored keys in a browser, so the fake must too. */
function fakeStorage() {
  const storage = Object.create({
    getItem(this: Record<string, string>, key: string) {
      return Object.hasOwn(this, key) ? this[key] : null;
    },
    setItem(this: Record<string, string>, key: string, value: string) {
      this[key] = value;
    },
    removeItem(this: Record<string, string>, key: string) {
      delete this[key];
    },
  }) as Storage;
  return storage;
}

beforeEach(() => {
  vi.stubGlobal("sessionStorage", fakeStorage());
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("draft storage", () => {
  it("round-trips a draft and clears one key", () => {
    writeDraft(draftKeys.newCocktail, { name: "Negroni" });
    writeDraft(draftKeys.cocktail("abc"), { name: "Martini" });
    expect(readDraft(draftKeys.newCocktail)).toEqual({ name: "Negroni" });
    clearDraft(draftKeys.newCocktail);
    expect(readDraft(draftKeys.newCocktail)).toBeNull();
    expect(listDraftKeys()).toEqual(["hb_draft:cocktail:abc"]);
  });

  it("records when the draft was saved and what it was started from, outside its fields", () => {
    vi.useFakeTimers({ now: new Date("2026-03-01T12:00:00Z") });
    writeDraft(draftKeys.cocktail("abc"), { name: "Martini" }, "2026-02-01T00:00:00Z");
    vi.useRealTimers();
    expect(readDraft(draftKeys.cocktail("abc"))).toEqual({ name: "Martini" });
    expect(readDraftMeta(draftKeys.cocktail("abc"))).toEqual({
      savedAt: "2026-03-01T12:00:00.000Z",
      baseUpdatedAt: "2026-02-01T00:00:00Z",
    });
  });

  it("reads a draft stored before it had metadata", () => {
    sessionStorage.setItem(draftKeys.newCocktail, JSON.stringify({ name: "Old" }));
    expect(readDraft(draftKeys.newCocktail)).toEqual({ name: "Old" });
    expect(readDraftMeta(draftKeys.newCocktail)).toEqual({});
  });

  it("uses the hb_draft keys the design names", () => {
    expect([draftKeys.newCocktail, draftKeys.newIngredient, draftKeys.newBottle("i1")]).toEqual([
      "hb_draft:cocktail:new",
      "hb_draft:inventory:new-ingredient",
      "hb_draft:inventory:new-bottle:i1",
    ]);
  });

  it("wipes every draft and nothing else", () => {
    writeDraft(draftKeys.newCocktail, {});
    writeDraft(draftKeys.bottle("b"), {});
    sessionStorage.setItem("unrelated", "1");
    clearAllCatalogDrafts();
    expect(Object.keys(sessionStorage)).toEqual(["unrelated"]);
  });

  it.each(["not json", "null", "[1]", '"text"'])("ignores a stored value of %s", (stored) => {
    sessionStorage.setItem(draftKeys.newCocktail, stored);
    expect(readDraft(draftKeys.newCocktail)).toBeNull();
  });

  it("tolerates blocked storage", () => {
    const blocked = () => {
      throw new Error("blocked");
    };
    vi.stubGlobal("sessionStorage", { getItem: blocked, setItem: blocked, removeItem: blocked });
    expect(() => writeDraft(draftKeys.newCocktail, {})).not.toThrow();
    expect(readDraft(draftKeys.newCocktail)).toBeNull();
    expect(() => clearDraft(draftKeys.newCocktail)).not.toThrow();
  });
});

describe("logout draft cleanup", () => {
  it.each([
    [
      "throws",
      () => {
        throw new Error("boom");
      },
    ],
    ["rejects", () => Promise.reject(new Error("boom"))],
  ])("runs the remaining cleanups and the sweep when a callback %s", async (_, failing) => {
    const rest = vi.fn();
    const unregister = [registerDraftCleanup(failing), registerDraftCleanup(rest)];
    writeDraft(draftKeys.newCocktail, { name: "x" });
    try {
      expect(() => clearDrafts()).not.toThrow();
      expect(rest).toHaveBeenCalledOnce();
      expect(listDraftKeys()).toEqual([]);
      // Lets the rejection handler run; an unhandled one would fail the run.
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(console.warn).toHaveBeenCalledOnce();
    } finally {
      unregister.forEach((off) => off());
    }
  });

  it("stops calling an unregistered cleanup", () => {
    const cleanup = vi.fn();
    registerDraftCleanup(cleanup)();
    clearDrafts();
    expect(cleanup).not.toHaveBeenCalled();
  });
});
