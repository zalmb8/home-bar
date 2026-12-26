import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  clearSettingsDraft,
  loadSettingsDraft,
  parseDraft,
  SETTINGS_DRAFT_KEY,
  storeSettingsDraft,
  type Draft,
} from "@/components/promotion/admin-draft";
import { clearDrafts } from "@/components/shell/AppHeader";

const draft: Draft = { slideDuration: "12", commentSeconds: "7", rotateComments: true, pinned: ["a"], excluded: ["b"] };
const BASE = "2026-02-01T00:00:00.000Z";

/** `Object.keys(sessionStorage)` lists the stored keys in a browser, so the fake must too. */
const fakeStorage = () =>
  Object.create({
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

beforeEach(() => vi.stubGlobal("sessionStorage", fakeStorage()));
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("Promotion Mode settings draft", () => {
  it("round-trips the form values and their metadata under an hb_draft key", () => {
    vi.useFakeTimers({ now: new Date("2026-03-01T12:00:00Z") });
    storeSettingsDraft(draft, BASE);
    expect(SETTINGS_DRAFT_KEY).toBe("hb_draft:promotion:settings");
    expect(loadSettingsDraft()).toEqual({ draft, savedAt: "2026-03-01T12:00:00.000Z", baseUpdatedAt: BASE });
    clearSettingsDraft();
    expect(loadSettingsDraft()).toBeNull();
  });

  it("moves savedAt only when the draft or what it started from changes", () => {
    vi.useFakeTimers({ now: new Date("2026-03-01T12:00:00Z") });
    storeSettingsDraft(draft, BASE);
    vi.setSystemTime(new Date("2026-03-01T13:00:00Z"));
    storeSettingsDraft({ ...draft }, BASE);
    expect(loadSettingsDraft()?.savedAt).toBe("2026-03-01T12:00:00.000Z");
    storeSettingsDraft({ ...draft, slideDuration: "13" }, BASE);
    expect(loadSettingsDraft()?.savedAt).toBe("2026-03-01T13:00:00.000Z");
  });

  it("deduplicates ids, never keeps one both pinned and excluded, and drops unknown fields", () => {
    expect(parseDraft({ ...draft, pinned: ["a", "a"], excluded: ["a", "b", "b"], token: "x" })).toEqual(draft);
  });

  it.each([
    "not json",
    "null",
    "[]",
    "{}",
    JSON.stringify({ ...draft, slideDuration: 12 }),
    JSON.stringify({ ...draft, commentSeconds: null }),
    JSON.stringify({ ...draft, rotateComments: "true" }),
    JSON.stringify({ ...draft, pinned: "a" }),
    JSON.stringify({ ...draft, excluded: [1] }),
  ])("ignores the stored value %s", (value) => {
    sessionStorage.setItem(SETTINGS_DRAFT_KEY, value);
    expect(loadSettingsDraft()).toBeNull();
  });

  it("ignores metadata that is not a time", () => {
    sessionStorage.setItem(SETTINGS_DRAFT_KEY, JSON.stringify({ ...draft, $meta: { savedAt: 5, baseUpdatedAt: "soon" } }));
    expect(loadSettingsDraft()).toEqual({ draft, savedAt: undefined, baseUpdatedAt: undefined });
    sessionStorage.setItem(SETTINGS_DRAFT_KEY, JSON.stringify({ ...draft, $meta: null }));
    expect(loadSettingsDraft()?.draft).toEqual(draft);
  });

  it("never throws when storage is blocked or full", () => {
    const blocked = () => {
      throw new Error("blocked");
    };
    vi.stubGlobal("sessionStorage", { getItem: blocked, setItem: blocked, removeItem: blocked });
    expect(() => storeSettingsDraft(draft, BASE)).not.toThrow();
    expect(loadSettingsDraft()).toBeNull();
    expect(() => clearSettingsDraft()).not.toThrow();
  });

  it("is swept by sign-out", () => {
    storeSettingsDraft(draft, BASE);
    clearDrafts();
    expect(sessionStorage.getItem(SETTINGS_DRAFT_KEY)).toBeNull();
  });
});
