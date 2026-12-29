import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  isStaleReviewDraft,
  keepReviewDraft,
  readReviewDraft,
  readReviewDraftMeta,
  reviewDraftKey,
  sweepForeignReviewDrafts,
} from "@/components/reviews/review-draft";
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
const me = "user-a";
const other = "user-b";

beforeEach(() => vi.stubGlobal("sessionStorage", fakeStorage()));
afterEach(() => vi.unstubAllGlobals());

describe("review drafts", () => {
  it("is kept per Cocktail under the draft prefix", () => {
    expect(key).toBe("hb_draft:review:abc");
    keepReviewDraft(key, { rating: 4.5, comment: "New" }, saved, me);
    expect(readReviewDraft(key, me)).toEqual({ rating: 4.5, comment: "New" });
    expect(readReviewDraft(reviewDraftKey("other"), me)).toBeNull();
  });

  it("is removed once the fields match the saved Review again", () => {
    keepReviewDraft(key, { rating: 3, comment: "New" }, saved, me);
    keepReviewDraft(key, saved, saved, me);
    expect(sessionStorage.getItem(key)).toBeNull();
  });

  it("treats a difference the server would trim away as no change", () => {
    keepReviewDraft(key, { rating: 3, comment: "Saved \n" }, saved, me);
    expect(sessionStorage.getItem(key)).toBeNull();
  });

  it("accepts no rating and every half-star step", () => {
    for (const rating of [null, 1, 1.5, 2, 2.5, 3, 3.5, 4, 4.5, 5]) {
      sessionStorage.setItem(key, JSON.stringify({ rating, comment: "", $meta: { authorId: me } }));
      expect(readReviewDraft(key, me)).toEqual({ rating, comment: "" });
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
    expect(readReviewDraft(key, me)).toBeNull();
  });

  it("tolerates blocked storage", () => {
    const blocked = () => {
      throw new Error("blocked");
    };
    vi.stubGlobal("sessionStorage", { getItem: blocked, setItem: blocked, removeItem: blocked });
    expect(() => keepReviewDraft(key, { rating: 1, comment: "x" }, saved, me)).not.toThrow();
    expect(() => keepReviewDraft(key, saved, saved, me)).not.toThrow();
    expect(readReviewDraft(key, me)).toBeNull();
  });

  it("is swept by sign-out", () => {
    keepReviewDraft(key, { rating: 1, comment: "x" }, saved, me);
    sessionStorage.setItem("unrelated", "1");
    clearDrafts();
    expect(Object.keys(sessionStorage)).toEqual(["unrelated"]);
  });
});

describe("review draft base (#262)", () => {
  const older = "2026-01-01T10:00:00.000Z";
  const newer = "2026-01-02T10:00:00.000Z";
  const draft = { rating: 4, comment: "Draft" };
  const store = (meta: unknown) => sessionStorage.setItem(key, JSON.stringify({ ...draft, $meta: meta }));

  it("records the saved Review's updatedAt when a draft starts", () => {
    keepReviewDraft(key, draft, saved, me, older);
    expect(readReviewDraftMeta(key)).toEqual({ savedAt: expect.any(String), baseUpdatedAt: older });
  });

  it("keeps the original base through later edits, even once the saved Review is newer", () => {
    keepReviewDraft(key, draft, saved, me, older);
    keepReviewDraft(key, { rating: 4, comment: "Edited after a reload" }, saved, me, newer);
    expect(readReviewDraftMeta(key).baseUpdatedAt).toBe(older);
  });

  it("does not give a baseless draft a base on a later edit", () => {
    keepReviewDraft(key, draft, saved, me);
    keepReviewDraft(key, { rating: 4, comment: "More" }, saved, me, newer);
    expect(readReviewDraftMeta(key).baseUpdatedAt).toBeUndefined();
  });

  it("takes a fresh base once the draft has been cleared", () => {
    keepReviewDraft(key, draft, saved, me, older);
    expect(keepReviewDraft(key, saved, saved, me, newer)).toBe(false);
    expect(keepReviewDraft(key, draft, saved, me, newer)).toBe(true);
    expect(readReviewDraftMeta(key).baseUpdatedAt).toBe(newer);
  });

  it.each([
    { authorId: me, savedAt: "nope", baseUpdatedAt: "nope" },
    { authorId: me, savedAt: 1, baseUpdatedAt: {} },
  ])(
    "ignores the stored $meta %j",
    (meta) => {
      store(meta);
      expect(readReviewDraft(key, me)).toEqual(draft);
      expect(readReviewDraftMeta(key)).toEqual({});
    },
  );

  it("is stale only when a saved Review is newer than the base, or the base is unknown", () => {
    expect(isStaleReviewDraft(older, newer)).toBe(true);
    expect(isStaleReviewDraft(older, older)).toBe(false);
    expect(isStaleReviewDraft(newer, older)).toBe(false);
    expect(isStaleReviewDraft(undefined, newer)).toBe(true);
    expect(isStaleReviewDraft(older, undefined)).toBe(false);
    expect(isStaleReviewDraft(undefined, undefined)).toBe(false);
  });
});

describe("review draft owner (#263)", () => {
  const theirs = "2026-01-01T10:00:00.000Z";
  const mine = "2026-01-02T10:00:00.000Z";
  const draft = { rating: 4, comment: "Draft" };
  const store = (at: string, meta?: unknown) => sessionStorage.setItem(at, JSON.stringify({ ...draft, $meta: meta }));

  it("round-trips the author's own draft and keeps its base across edits", () => {
    keepReviewDraft(key, draft, saved, me, theirs);
    keepReviewDraft(key, { rating: 5, comment: "Edited" }, saved, me, mine);
    expect(readReviewDraft(key, me)).toEqual({ rating: 5, comment: "Edited" });
    expect(readReviewDraftMeta(key).baseUpdatedAt).toBe(theirs);
  });

  it.each([
    ["another author's", { authorId: other, baseUpdatedAt: theirs }],
    ["a legacy unscoped", { baseUpdatedAt: theirs }],
    ["a $meta-less", undefined],
    ["an empty-author", { authorId: "" }],
  ])("deletes %s draft instead of returning it", (_, meta) => {
    store(key, meta);
    expect(readReviewDraft(key, me)).toBeNull();
    expect(sessionStorage.getItem(key)).toBeNull();
  });

  it.each([
    ["another author's", { authorId: other, baseUpdatedAt: theirs }],
    ["a legacy unscoped", { baseUpdatedAt: theirs }],
  ])("never inherits the base of %s draft", (_, meta) => {
    store(key, meta);
    keepReviewDraft(key, draft, saved, me, mine);
    expect(readReviewDraftMeta(key).baseUpdatedAt).toBe(mine);
    expect(JSON.parse(sessionStorage.getItem(key)!).$meta.authorId).toBe(me);
  });

  it("sweeps only the review drafts that are not the author's", () => {
    const kept = [reviewDraftKey("mine"), "hb_draft:cocktail:new", "unrelated"];
    store(kept[0]!, { authorId: me });
    store(kept[1]!);
    sessionStorage.setItem(kept[2]!, "1");
    store(reviewDraftKey("theirs"), { authorId: other });
    store(reviewDraftKey("legacy"));
    sessionStorage.setItem(reviewDraftKey("corrupt"), "{not json");
    sweepForeignReviewDrafts(me);
    expect(Object.keys(sessionStorage).sort()).toEqual([...kept].sort());
  });

  it("tolerates blocked storage during the sweep", () => {
    vi.stubGlobal(
      "sessionStorage",
      new Proxy({}, { get: () => { throw new Error("blocked"); }, ownKeys: () => { throw new Error("blocked"); } }),
    );
    expect(() => sweepForeignReviewDrafts(me)).not.toThrow();
  });
});
