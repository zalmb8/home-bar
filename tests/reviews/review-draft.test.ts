import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { keepReviewDraft, readReviewDraft, reviewDraftKey } from "@/components/reviews/review-draft";
import { clearDrafts } from "@/components/shell/AppHeader";

/** `Object.keys(sessionStorage)` lists the stored keys in a browser, so the fake must too. */
function fakeStorage() {
  const storage: Record<string, unknown> = {};
  Object.defineProperties(storage, {
    getItem: { value: (key: string) => (storage[key] as string | undefined) ?? null },
    setItem: { value: (key: string, value: string) => void (storage[key] = value) },
    removeItem: { value: (key: string) => void delete storage[key] },
  });
  return storage;
}

const key = reviewDraftKey("abc");
const saved = { rating: 3, comment: "Saved" };

beforeEach(() => vi.stubGlobal("sessionStorage", fakeStorage()));
afterEach(() => vi.unstubAllGlobals());

describe("review drafts", () => {
  it("is kept per Cocktail under the draft prefix", () => {
    expect(key).toBe("hb_draft:review:abc");
    keepReviewDraft(key, { rating: 4.5, comment: "New" }, saved);
    expect(readReviewDraft(key)).toEqual({ rating: 4.5, comment: "New" });
    expect(readReviewDraft(reviewDraftKey("other"))).toBeNull();
  });

  it("is removed once the fields match the saved Review again", () => {
    keepReviewDraft(key, { rating: 3, comment: "New" }, saved);
    keepReviewDraft(key, saved, saved);
    expect(sessionStorage.getItem(key)).toBeNull();
  });

  it("treats a difference the server would trim away as no change", () => {
    keepReviewDraft(key, { rating: 3, comment: "Saved \n" }, saved);
    expect(sessionStorage.getItem(key)).toBeNull();
  });

  it("accepts no rating and every half-star step", () => {
    for (const rating of [null, 1, 1.5, 2, 2.5, 3, 3.5, 4, 4.5, 5]) {
      sessionStorage.setItem(key, JSON.stringify({ rating, comment: "" }));
      expect(readReviewDraft(key)).toEqual({ rating, comment: "" });
    }
  });

  it.each([
    "{not json",
    "null",
    "[]",
    '"text"',
    "{}",
    '{"rating":0,"comment":""}',
    '{"rating":4.2,"comment":""}',
    '{"rating":6,"comment":""}',
    '{"rating":"4","comment":""}',
    '{"rating":4}',
    '{"rating":4,"comment":7}',
  ])("ignores the stored value %s", (value) => {
    sessionStorage.setItem(key, value);
    expect(readReviewDraft(key)).toBeNull();
  });

  it("tolerates blocked storage", () => {
    const blocked = () => {
      throw new Error("blocked");
    };
    vi.stubGlobal("sessionStorage", { getItem: blocked, setItem: blocked, removeItem: blocked });
    expect(() => keepReviewDraft(key, { rating: 1, comment: "x" }, saved)).not.toThrow();
    expect(() => keepReviewDraft(key, saved, saved)).not.toThrow();
    expect(readReviewDraft(key)).toBeNull();
  });

  it("is swept by sign-out", () => {
    keepReviewDraft(key, { rating: 1, comment: "x" }, saved);
    sessionStorage.setItem("unrelated", "1");
    clearDrafts();
    expect(Object.keys(sessionStorage)).toEqual(["unrelated"]);
  });
});
