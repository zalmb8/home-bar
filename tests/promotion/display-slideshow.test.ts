// STR-033 review findings: the real slideshow module under fake timers, with stubbed media, Image and
// ObjectURLs.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createSlideshow, type SlideshowView } from "@/components/promotion/display-slideshow";
import type { PromotionDeckPayload, PromotionSlide } from "@/modules/promotion/client/offline-store";

const SLIDE_MS = 10_000;

interface SlideOptions {
  photo?: string;
  avatar?: string;
  qr?: string;
}

function slide(id: string, options: SlideOptions = {}): PromotionSlide {
  const photoId = options.photo ?? `${id}1`;
  return {
    cocktailId: id,
    name: id,
    description: "",
    isPinned: false,
    tags: [],
    keyIngredients: [],
    heroPhoto: { photoId, displayUrl: `/hero/${photoId}`, width: 4, height: 3 },
    aggregateRating: { averageRating: 5, reviewCount: 1 },
    highRaterComments: options.avatar
      ? [
          {
            reviewId: `r-${id}`,
            cocktailId: id,
            rating: 5,
            comment: id,
            authorDisplayName: id,
            authorAvatarUrl: options.avatar,
            createdAt: "",
            updatedAt: "",
          },
        ]
      : [],
    qrUrl: options.qr ?? `qr-${id}`,
  };
}

const deck = (...slides: PromotionSlide[]): PromotionDeckPayload => ({
  deckVersion: "v",
  serverTime: "",
  qrTokenExpiresAt: null,
  rotationSettings: { slideDurationSeconds: SLIDE_MS / 1000, rotateCommentsWithinSlide: true, commentRotationSeconds: 3 },
  standbyQrUrl: "qr-standby",
  slides,
});

/** ObjectURL to the media URL it was made from. */
let created: Map<string, string>;
let revocations: Map<string, number>;
let decoding: Map<string, "hang" | "reject">;
let held: Map<string, () => void>;
let holding: Set<string>;
let failures: Map<string, number>;

function harness(options: { onTransition?: () => void } = {}) {
  const history: SlideshowView[] = [];
  const sources = new WeakMap<Blob, string>();
  let view: SlideshowView = { slots: [null, null], activeSlot: 0, mode: "idle", standbyQrUrl: null };
  let transitions = 0;

  vi.spyOn(URL, "createObjectURL").mockImplementation((blob) => {
    const url = `blob:${created.size}`;
    created.set(url, sources.get(blob as Blob)!);
    return url;
  });
  vi.spyOn(URL, "revokeObjectURL").mockImplementation((url) => {
    revocations.set(url, (revocations.get(url) ?? 0) + 1);
  });

  const show = createSlideshow({
    loadMedia: async (url) => {
      if (holding.has(url)) await new Promise<void>((resolve) => held.set(url, resolve));
      const left = failures.get(url) ?? 0;
      if (left > 0) {
        failures.set(url, left - 1);
        return null;
      }
      const blob = new Blob([url]);
      sources.set(blob, url);
      return blob;
    },
    onTransition: () => {
      transitions += 1;
      options.onTransition?.();
    },
    onChange: (next) => {
      view = next;
      history.push(next);
    },
  });

  const active = () => (view.mode === "slides" ? view.slots[view.activeSlot] : null);
  return {
    show,
    history,
    view: () => view,
    active,
    name: () => active()?.slide.name ?? null,
    photoShown: () => created.get(active()?.heroUrl ?? "")?.replace("/hero/", "") ?? null,
    transitions: () => transitions,
    run: (ms: number) => vi.advanceTimersByTimeAsync(ms),
    release(url: string) {
      holding.delete(url);
      held.get(url)?.();
    },
  };
}

type Harness = ReturnType<typeof harness>;

/**
 * Nothing on screen is revoked, nothing is revoked twice, at most one hero waits off screen, and with
 * two or more slides another transition is on its way. Then a reset must leave nothing behind.
 */
async function settleAndCheck(h: Harness, slides: number): Promise<void> {
  const shown = h.view().slots.flatMap((slot) => (slot ? [slot.heroUrl, ...Object.values(slot.avatars)] : []));
  for (const url of shown) expect(revocations.get(url) ?? 0).toBe(0);
  const offScreen = [...created.keys()].filter((url) => !revocations.has(url) && !shown.includes(url));
  expect(offScreen.length).toBeLessThanOrEqual(1);
  if (slides >= 2) {
    const before = h.transitions();
    await h.run(SLIDE_MS + 1_000);
    expect(h.transitions()).toBeGreaterThan(before);
  }
  h.show.reset();
  await h.run(20_000);
  for (const url of created.keys()) expect([url, revocations.get(url)]).toEqual([url, 1]);
}

beforeEach(() => {
  vi.useFakeTimers();
  created = new Map();
  revocations = new Map();
  decoding = new Map();
  held = new Map();
  holding = new Set();
  failures = new Map();
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.stubGlobal(
    "Image",
    class {
      src = "";
      decode(): Promise<void> {
        const mode = decoding.get(created.get(this.src)!);
        if (mode === "hang") return new Promise(() => {});
        return mode === "reject" ? Promise.reject(new Error("corrupt")) : Promise.resolve();
      }
    },
  );
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const activeNames = (views: SlideshowView[]) => views.map((v) => v.slots[v.activeSlot]?.slide.name ?? null);

describe("a deck that changes while the incoming avatars load", () => {
  async function heldAtAvatar() {
    const h = harness();
    holding.add("/avatar/b");
    h.show.applyDeck(deck(slide("A"), slide("B", { avatar: "/avatar/b" }), slide("C")));
    await h.run(SLIDE_MS + 100);
    expect(h.name()).toBe("A");
    return h;
  }

  it("never shows a removed Cocktail, and rotation continues", async () => {
    const h = await heldAtAvatar();
    h.show.applyDeck(deck(slide("A"), slide("C")));
    const from = h.history.length;
    h.release("/avatar/b");
    await h.run(600);
    expect(h.name()).toBe("C");
    await h.run(SLIDE_MS);
    expect(h.name()).toBe("A");
    await h.run(SLIDE_MS);
    expect(h.name()).toBe("C");
    expect(activeNames(h.history.slice(from))).not.toContain("B");
    await settleAndCheck(h, 2);
  });

  it("never shows a photo that was replaced", async () => {
    const h = await heldAtAvatar();
    h.show.applyDeck(deck(slide("A"), slide("B", { photo: "B2", avatar: "/avatar/b" }), slide("C")));
    h.release("/avatar/b");
    await h.run(600);
    expect(h.name()).toBe("B");
    expect(h.photoShown()).toBe("B2");
    expect(h.active()!.slide.heroPhoto.photoId).toBe("B2");
    await settleAndCheck(h, 3);
  });
});

describe("a transition that goes wrong", () => {
  it.each(["hang", "reject"] as const)("skips a photo whose decode() would %s", async (mode) => {
    const h = harness();
    decoding.set("/hero/B1", mode);
    h.show.applyDeck(deck(slide("A"), slide("B"), slide("C")));
    // A hung decode is given up on 10s after its preload began, just after the first slide's time is up.
    await h.run(SLIDE_MS + 1_000);
    expect(h.name()).toBe("C");
    await h.run(SLIDE_MS);
    expect(h.name()).toBe("A");
    expect(activeNames(h.history)).not.toContain("B");
    await settleAndCheck(h, 3);
  });

  it("keeps rotating after a throw", async () => {
    let calls = 0;
    const h = harness({
      onTransition: () => {
        if (++calls === 2) throw new Error("boom");
      },
    });
    h.show.applyDeck(deck(slide("A"), slide("B"), slide("C")));
    await h.run(SLIDE_MS + 600);
    expect(h.name()).toBe("A");
    await h.run(SLIDE_MS + 600);
    expect(h.name()).toBe("B");
    await settleAndCheck(h, 3);
  });
});

describe("a slide that stays up after its reviewer photos were revoked (RES-Q2)", () => {
  /** Every avatar the active slot names is a live ObjectURL. */
  function expectLiveAvatar(h: Harness, url: string): void {
    const objectUrl = h.active()!.avatars[url];
    expect(objectUrl).toBeDefined();
    expect(revocations.get(objectUrl!) ?? 0).toBe(0);
  }

  const withAvatar = (id: string) => slide(id, { avatar: `/avatar/${id.toLowerCase()}` });

  it("reloads them when the slide is held because nothing else can be shown", async () => {
    const h = harness();
    holding.add("/avatar/b");
    failures.set("/hero/C1", Infinity);
    h.show.applyDeck(deck(withAvatar("A"), withAvatar("B")));
    await h.run(SLIDE_MS + 100);
    // B is dropped while its avatar loads, and C cannot be shown, so A is held.
    h.show.applyDeck(deck(withAvatar("A"), slide("C")));
    h.release("/avatar/b");
    await h.run(600);
    expect(h.name()).toBe("A");
    expectLiveAvatar(h, "/avatar/a");
    await settleAndCheck(h, 1);
  });

  it("reloads them when the transition throws", async () => {
    const h = harness();
    const create = vi.mocked(URL.createObjectURL).getMockImplementation()!;
    let thrown = false;
    vi.mocked(URL.createObjectURL).mockImplementation((blob) => {
      const url = create(blob);
      if (!thrown && created.get(url) === "/avatar/b") {
        thrown = true;
        created.delete(url);
        throw new Error("out of memory");
      }
      return url;
    });
    h.show.applyDeck(deck(withAvatar("A"), withAvatar("B")));
    await h.run(SLIDE_MS + 600);
    expect(thrown).toBe(true);
    expect(h.name()).toBe("A");
    expectLiveAvatar(h, "/avatar/a");
    await settleAndCheck(h, 2);
  });
});

describe("a single slide whose photo is replaced", () => {
  it.each([0, 1])("shows the new photo when its first %i loads fail", async (failed) => {
    const h = harness();
    h.show.applyDeck(deck(slide("A")));
    await h.run(1_000);
    failures.set("/hero/A2", failed);
    h.show.applyDeck(deck(slide("A", { photo: "A2" })));
    await h.run(600);
    if (failed) {
      // Until the new photo arrives the description of the slide still matches its pixels.
      expect(h.photoShown()).toBe("A1");
      expect(h.active()!.slide.heroPhoto.photoId).toBe("A1");
      await h.run(SLIDE_MS + 600);
    }
    expect(h.photoShown()).toBe("A2");
    expect(h.active()!.slide.heroPhoto.photoId).toBe("A2");
    const loaded = created.size;
    await h.run(3 * SLIDE_MS);
    expect(created.size).toBe(loaded);
    await settleAndCheck(h, 1);
  });
});

describe("an old QR code after a reconnect", () => {
  const qrValues = (views: SlideshowView[]) => views.flatMap((v) => v.slots.map((slot) => slot?.slide.qrUrl));

  it.each([
    ["at a steady slide", 1_000],
    ["during the crossfade", SLIDE_MS + 100],
  ])("is gone from both slots when the visible Cocktail is removed %s", async (_label, at) => {
    const h = harness();
    h.show.applyDeck(deck(slide("A", { qr: "OLD-A" }), slide("B", { qr: "OLD-B" }), slide("C", { qr: "OLD-C" })));
    await h.run(at);
    const visible = h.name()!;
    const rest = ["A", "B", "C"].filter((id) => id !== visible);
    for (const id of rest) holding.add(`/hero/${id}1`);
    h.show.applyDeck(deck(...rest.map((id) => slide(id, { qr: `NEW-${id}` }))));
    // What React renders: the state when applyDeck returns, and every state after it.
    const from = h.history.length - 1;
    await h.run(100);
    for (const id of rest) h.release(`/hero/${id}1`);
    await h.run(600);
    expect(qrValues(h.history.slice(from)).filter((qr) => qr?.startsWith("OLD"))).toEqual([]);
    await settleAndCheck(h, 2);
  });
});

describe("a deck applied during the crossfade while the visible Cocktail stays", () => {
  it("leaves no slot holding the outgoing slide's old QR code (COR-Q4)", async () => {
    const h = harness();
    h.show.applyDeck(deck(slide("A", { qr: "OLD-A" }), slide("B", { qr: "OLD-B" })));
    await h.run(SLIDE_MS + 100);
    expect(h.name()).toBe("B");
    expect(h.view().slots.map((s) => s?.slide.qrUrl)).toContain("OLD-A");
    h.show.applyDeck(deck(slide("B", { qr: "NEW-B" }), slide("C", { qr: "NEW-C" })));
    expect(h.view().slots.map((s) => s?.slide.qrUrl)).not.toContain("OLD-A");
    await settleAndCheck(h, 2);
  });
});

describe("decks that shrink and grow", () => {
  it("does not hold a slide for two durations when [A,B,C,D] becomes [B,C] mid-transition", async () => {
    const h = harness();
    h.show.applyDeck(deck(slide("A"), slide("B"), slide("C"), slide("D")));
    holding.add("/hero/D1");
    await h.run(3 * SLIDE_MS + 100);
    expect(h.name()).toBe("C");
    h.show.applyDeck(deck(slide("B"), slide("C")));
    h.release("/hero/D1");
    await h.run(600);
    expect(h.name()).toBe("B");
    await settleAndCheck(h, 2);
  });

  it("survives 0 and 1 slides and grows back", async () => {
    const h = harness();
    h.show.applyDeck(deck(slide("A"), slide("B")));
    await h.run(1_000);
    h.show.applyDeck(deck());
    await h.run(1_000);
    expect(h.view().mode).toBe("standby");
    h.show.applyDeck(deck(slide("C")));
    await h.run(3 * SLIDE_MS);
    expect(h.name()).toBe("C");
    h.show.applyDeck(deck(slide("C"), slide("D")));
    await h.run(SLIDE_MS + 600);
    expect(h.name()).toBe("D");
    h.show.applyDeck(deck(slide("D")));
    await h.run(2 * SLIDE_MS);
    h.show.applyDeck(deck(slide("D"), slide("E")));
    await h.run(SLIDE_MS + 600);
    expect(h.name()).toBe("E");
    await settleAndCheck(h, 2);
  });
});
