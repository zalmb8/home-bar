// The recycled 2-slot slideshow (STR-033 §3-§4): which slide each slot holds, every ObjectURL it owns,
// and the chained timers that move between them. Plain TypeScript so React only has to render it.

import type { PromotionDeckPayload, PromotionHighRaterComment, PromotionSlide } from "@/modules/promotion/client/offline-store";

export const CROSSFADE_MS = 500;
const RETIRE_MS = 550;
/** A reviewer photo that is slower than this falls back to initials rather than holding up the slide. */
const AVATAR_WAIT_MS = 2_000;
/** A decode that never settles would otherwise end the timer chain. */
const DECODE_WAIT_MS = 10_000;

export type SlotIndex = 0 | 1;

export interface SlotView {
  slide: PromotionSlide;
  heroUrl: string;
  /** Avatar media URL to ObjectURL. A missing entry renders initials. */
  avatars: Record<string, string>;
  commentIndex: number;
}

export interface SlideshowView {
  slots: [SlotView | null, SlotView | null];
  activeSlot: SlotIndex;
  mode: "idle" | "slides" | "standby";
  standbyQrUrl: string | null;
}

export interface SlideshowDeps {
  loadMedia(url: string, signal: AbortSignal): Promise<Blob | null>;
  /** Called at the start of every slide transition. */
  onTransition(): void;
  onChange(view: SlideshowView): void;
}

export const INITIAL_VIEW: SlideshowView = { slots: [null, null], activeSlot: 0, mode: "idle", standbyQrUrl: null };

interface SlotUrls {
  hero: string | null;
  avatars: Map<string, string>;
}

interface Preload {
  slot: SlotIndex;
  cocktailId: string;
  photoId: string;
  abort: AbortController;
  heroUrl: Promise<string | null>;
}

const other = (slot: SlotIndex): SlotIndex => (slot === 0 ? 1 : 0);

const avatarUrlsOf = (slide: PromotionSlide): string[] => [
  ...new Set(slide.highRaterComments.flatMap((c) => (c.authorAvatarUrl ? [c.authorAvatarUrl] : []))),
];

const holds = (comments: PromotionHighRaterComment[], wanted: PromotionHighRaterComment) =>
  comments.some((c) => c.reviewId === wanted.reviewId && c.updatedAt === wanted.updatedAt);

/** `image.decode()`, given up on after a deadline or an abort. */
function decodeWithin(image: HTMLImageElement, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const settle = (done: () => void) => {
      clearTimeout(timer);
      signal.removeEventListener("abort", abandon);
      done();
    };
    const abandon = () => settle(() => reject(new Error("Image decode abandoned")));
    const timer = setTimeout(abandon, DECODE_WAIT_MS);
    signal.addEventListener("abort", abandon);
    image.decode().then(
      () => settle(resolve),
      (error: unknown) => settle(() => reject(error)),
    );
  });
}

export function createSlideshow(deps: SlideshowDeps) {
  const urls: [SlotUrls, SlotUrls] = [
    { hero: null, avatars: new Map() },
    { hero: null, avatars: new Map() },
  ];
  let view: SlideshowView = INITIAL_VIEW;
  /** Always the newest deck: what is not on screen yet is simply the pending deck. */
  let deck: PromotionDeckPayload | null = null;
  let preload: Preload | null = null;
  /** Bumped by every new transition and by reset, so older async work drops out. */
  let epoch = 0;
  let advancing = false;
  let currentIndex = 0;
  let loads = new AbortController();
  let slideTimer: ReturnType<typeof setTimeout> | undefined;
  let commentTimer: ReturnType<typeof setTimeout> | undefined;
  let retireTimer: ReturnType<typeof setTimeout> | undefined;

  const visible = () => view.slots[view.activeSlot];
  const indexOf = (cocktailId: string) => deck?.slides.findIndex((s) => s.cocktailId === cocktailId) ?? -1;

  function emit(patch: Partial<SlideshowView> = {}): void {
    view = { ...view, ...patch };
    deps.onChange(view);
  }

  function setSlot(slot: SlotIndex, content: SlotView | null, patch: Partial<SlideshowView> = {}): void {
    const slots: SlideshowView["slots"] = [view.slots[0], view.slots[1]];
    slots[slot] = content;
    emit({ ...patch, slots });
  }

  function revokeAvatars(slot: SlotIndex, keep: ReadonlySet<string> = new Set()): void {
    for (const [url, objectUrl] of urls[slot].avatars) {
      if (keep.has(url)) continue;
      URL.revokeObjectURL(objectUrl);
      urls[slot].avatars.delete(url);
    }
  }

  function revokeSlot(slot: SlotIndex): void {
    if (urls[slot].hero) URL.revokeObjectURL(urls[slot].hero);
    urls[slot].hero = null;
    revokeAvatars(slot);
  }

  function discardPreload(): void {
    if (!preload) return;
    preload.abort.abort();
    revokeSlot(preload.slot);
    preload = null;
  }

  function clearSlideTimers(): void {
    clearTimeout(slideTimer);
    clearTimeout(commentTimer);
    slideTimer = undefined;
    commentTimer = undefined;
  }

  function finishRetire(): void {
    if (retireTimer === undefined) return;
    clearTimeout(retireTimer);
    retireTimer = undefined;
    const retired = other(view.activeSlot);
    revokeSlot(retired);
    setSlot(retired, null);
  }

  async function loadHero(slide: PromotionSlide, slot: SlotIndex, signal: AbortSignal): Promise<string | null> {
    let objectUrl: string | null = null;
    try {
      const blob = await deps.loadMedia(slide.heroPhoto.displayUrl, signal);
      if (signal.aborted || !blob) return null;
      objectUrl = URL.createObjectURL(blob);
      // Registered before the await, so a cancel revokes it at once.
      urls[slot].hero = objectUrl;
      const image = new Image();
      image.src = objectUrl;
      await decodeWithin(image, signal);
      if (!signal.aborted) return objectUrl;
    } catch {
      // Corrupt, hung or unreadable: skipped below.
    }
    // A cancel has already revoked what was registered.
    if (objectUrl && urls[slot].hero === objectUrl) {
      URL.revokeObjectURL(objectUrl);
      urls[slot].hero = null;
    }
    return null;
  }

  function startPreload(slide: PromotionSlide): Preload {
    discardPreload();
    const slot = other(view.activeSlot);
    revokeSlot(slot);
    if (view.slots[slot]) setSlot(slot, null);
    const abort = new AbortController();
    preload = {
      slot,
      cocktailId: slide.cocktailId,
      photoId: slide.heroPhoto.photoId,
      abort,
      heroUrl: loadHero(slide, slot, abort.signal),
    };
    return preload;
  }

  const preloadMatches = (slide: PromotionSlide) =>
    preload?.cocktailId === slide.cocktailId && preload.photoId === slide.heroPhoto.photoId;

  /** True while the slide on screen still has a photo the deck has replaced. */
  function photoReplaced(): boolean {
    const current = visible();
    if (!current) return false;
    const latest = deck?.slides[indexOf(current.slide.cocktailId)];
    return latest !== undefined && latest.heroPhoto.photoId !== current.slide.heroPhoto.photoId;
  }

  /** Loads the following hero ahead of time, once the outgoing one is gone. */
  function preloadNext(): void {
    const current = visible();
    if (advancing || retireTimer !== undefined || !deck || !current || deck.slides.length < 2) return;
    const index = indexOf(current.slide.cocktailId);
    const next = deck.slides[(index < 0 ? currentIndex : index + 1) % deck.slides.length]!;
    if (!preloadMatches(next)) startPreload(next);
  }

  /** Fills `slot` with the slide's reviewer photos, revoking any it no longer names. */
  async function loadAvatars(slide: PromotionSlide, slot: SlotIndex, run: number): Promise<void> {
    const wanted = avatarUrlsOf(slide);
    revokeAvatars(slot, new Set(wanted));
    const signal = loads.signal;
    await Promise.all(
      wanted.map(async (url) => {
        if (urls[slot].avatars.has(url)) return;
        let late = false;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const blob = await Promise.race([
          deps.loadMedia(url, signal).catch(() => null),
          new Promise<null>((resolve) => {
            timer = setTimeout(() => {
              late = true;
              resolve(null);
            }, AVATAR_WAIT_MS);
          }),
        ]);
        clearTimeout(timer);
        if (late || !blob || run !== epoch || urls[slot].avatars.has(url)) return;
        urls[slot].avatars.set(url, URL.createObjectURL(blob));
      }),
    );
  }

  /** Re-reads the visible slot's avatars after its comment list changed. */
  async function refreshAvatars(): Promise<void> {
    const slot = view.activeSlot;
    const current = view.slots[slot];
    if (!current) return;
    const run = epoch;
    await loadAvatars(current.slide, slot, run);
    const latest = view.slots[slot];
    if (run !== epoch || !latest) return;
    setSlot(slot, { ...latest, avatars: Object.fromEntries(urls[slot].avatars) });
  }

  function scheduleComment(): void {
    clearTimeout(commentTimer);
    commentTimer = undefined;
    const current = visible();
    const settings = deck?.rotationSettings;
    if (
      !current ||
      !settings?.rotateCommentsWithinSlide ||
      current.slide.highRaterComments.length < 2 ||
      settings.commentRotationSeconds >= settings.slideDurationSeconds
    ) {
      return;
    }
    commentTimer = setTimeout(() => {
      const latest = visible();
      if (!latest) return;
      const commentIndex = (latest.commentIndex + 1) % latest.slide.highRaterComments.length;
      setSlot(view.activeSlot, { ...latest, commentIndex });
      scheduleComment();
    }, settings.commentRotationSeconds * 1000);
  }

  function scheduleSlide(): void {
    clearTimeout(slideTimer);
    slideTimer = undefined;
    // One slide is held steadily, with no reload or fade, unless its new photo is still to be loaded.
    if (!deck?.slides.length || (deck.slides.length < 2 && !photoReplaced())) return;
    slideTimer = setTimeout(() => {
      slideTimer = undefined;
      void advance(followingIndex());
    }, deck.rotationSettings.slideDurationSeconds * 1000);
  }

  function showStandby(): void {
    clearSlideTimers();
    clearTimeout(retireTimer);
    retireTimer = undefined;
    discardPreload();
    revokeSlot(0);
    revokeSlot(1);
    emit({ slots: [null, null], mode: "standby" });
  }

  function commit(load: Preload, heroUrl: string, slide: PromotionSlide): void {
    const retired = view.activeSlot;
    setSlot(
      load.slot,
      { slide, heroUrl, avatars: Object.fromEntries(urls[load.slot].avatars), commentIndex: 0 },
      { activeSlot: load.slot, mode: "slides" },
    );
    currentIndex = Math.max(0, indexOf(slide.cocktailId));
    advancing = false;
    scheduleSlide();
    scheduleComment();
    retireTimer = setTimeout(() => {
      retireTimer = undefined;
      revokeSlot(retired);
      setSlot(retired, null);
      preloadNext();
    }, RETIRE_MS);
  }

  /** Where rotation continues from the slide on screen. */
  function followingIndex(): number {
    const current = visible();
    const index = current ? indexOf(current.slide.cocktailId) : -1;
    return index < 0 ? currentIndex : index + 1;
  }

  /** Transitions to the slide at `start`. A failure is retried, so the timer chain never ends. */
  async function advance(start: number): Promise<void> {
    if (!deck?.slides.length) return;
    clearSlideTimers();
    const run = ++epoch;
    advancing = true;
    try {
      await transition(start, run);
    } catch (error) {
      console.warn("[promotion] A slide transition failed", error);
      if (run !== epoch || !deck) return;
      advancing = false;
      discardPreload();
      clearSlideTimers();
      // The slide stays up, and its reviewer photos may already be revoked.
      void refreshAvatars();
      slideTimer = setTimeout(() => {
        slideTimer = undefined;
        void advance(followingIndex());
      }, deck.rotationSettings.slideDurationSeconds * 1000);
      scheduleComment();
    }
  }

  /** Skips any slide whose photo cannot be shown. */
  async function transition(start: number, run: number): Promise<void> {
    deps.onTransition();
    if (run !== epoch || !deck) return;
    finishRetire();

    const attempts = deck.slides.length;
    for (let attempt = 0; attempt < attempts && deck.slides.length > 0; attempt += 1) {
      const slide: PromotionSlide = deck.slides[(start + attempt) % deck.slides.length]!;
      const current = visible();
      if (current?.slide.cocktailId === slide.cocktailId && current.slide.heroPhoto.photoId === slide.heroPhoto.photoId) {
        break;
      }
      const load = preload && preloadMatches(slide) ? preload : startPreload(slide);
      const heroUrl = await load.heroUrl;
      if (run !== epoch || !deck) return;
      const latest = deck.slides.find((s) => s.cocktailId === slide.cocktailId);
      if (!heroUrl || !latest || load.abort.signal.aborted) {
        console.warn("[promotion] Skipping a slide whose photo cannot be shown");
        discardPreload();
        continue;
      }
      preload = null;
      // The outgoing reviewer photos are already painted, so revoking them now blanks nothing.
      revokeAvatars(view.activeSlot);
      await loadAvatars(latest, load.slot, run);
      if (run !== epoch || !deck) return;
      // The deck may have dropped or re-photographed this slide while the avatars loaded.
      const fresh = deck.slides.find(
        (s) => s.cocktailId === latest.cocktailId && s.heroPhoto.photoId === latest.heroPhoto.photoId,
      );
      if (!fresh) {
        revokeSlot(load.slot);
        return advance(followingIndex());
      }
      revokeAvatars(load.slot, new Set(avatarUrlsOf(fresh)));
      commit(load, heroUrl, fresh);
      return;
    }

    advancing = false;
    const current = visible();
    if (current && indexOf(current.slide.cocktailId) >= 0) {
      // Nothing else can be shown: hold this slide and try again after a full duration. Its reviewer
      // photos were revoked if an incoming slide got as far as loading its own.
      void refreshAvatars();
      scheduleSlide();
      scheduleComment();
      return;
    }
    showStandby();
    // Chained, never a tight loop.
    slideTimer = setTimeout(() => {
      slideTimer = undefined;
      void advance(0);
    }, deck.rotationSettings.slideDurationSeconds * 1000);
  }

  /** Applies a changed comment list or deck data to the slide on screen. */
  function updateVisible(current: SlotView, slide: PromotionSlide, commentIndex: number): void {
    setSlot(view.activeSlot, { ...current, slide, commentIndex });
  }

  function applyDeck(next: PromotionDeckPayload): void {
    const previous = deck;
    deck = next;
    view = { ...view, standbyQrUrl: next.standbyQrUrl };

    if (next.slides.length === 0) {
      epoch += 1;
      advancing = false;
      showStandby();
      return;
    }
    // A fading slot would otherwise keep drawing the QR code of the old deck.
    finishRetire();
    const current = visible();
    if (!current) {
      emit();
      // A first transition already under way reads the newest deck by itself.
      if (!advancing || previous?.slides.length === 0) void advance(0);
      return;
    }

    const shown = current.slide.highRaterComments[current.commentIndex] ?? null;
    const match = next.slides.find((s) => s.cocktailId === current.slide.cocktailId) ?? null;
    const preloadGone =
      preload !== null &&
      !next.slides.some((s) => s.cocktailId === preload!.cocktailId && s.heroPhoto.photoId === preload!.photoId);
    if (preloadGone) discardPreload();

    if (!match) {
      // Its code may be expired or from an old epoch, and it stays up until the next photo is ready.
      setSlot(view.activeSlot, { ...current, slide: { ...current.slide, qrUrl: null } });
      void advance(currentIndex % next.slides.length);
      return;
    }

    const shownChanged = shown !== null && !holds(match.highRaterComments, shown);
    const listChanged = current.slide.highRaterComments.some((c) => !holds(match.highRaterComments, c));
    const single = next.slides.length === 1;
    // The text follows the deck, but the photo's description must keep matching the pixels.
    const inPlace = { ...match, heroPhoto: current.slide.heroPhoto };

    if (shownChanged || listChanged) {
      const kept = shownChanged ? 0 : match.highRaterComments.findIndex((c) => c.reviewId === shown!.reviewId);
      updateVisible(current, inPlace, Math.max(0, kept));
      void refreshAvatars();
      if (!advancing) {
        if (shownChanged) scheduleSlide();
        scheduleComment();
      }
    } else if (single) {
      // No transition will ever come, so the whole slide is refreshed in place.
      const kept = shown ? match.highRaterComments.findIndex((c) => c.reviewId === shown.reviewId) : 0;
      updateVisible(current, inPlace, Math.max(0, kept));
      void refreshAvatars();
      if (!advancing && commentTimer === undefined) scheduleComment();
    } else {
      updateVisible(current, { ...current.slide, qrUrl: match.qrUrl }, current.commentIndex);
    }

    if (single && match.heroPhoto.photoId !== current.slide.heroPhoto.photoId) {
      void advance(0);
    } else if (preloadGone && advancing) {
      void advance(indexOf(match.cocktailId) + 1);
    } else if (!advancing) {
      if (single) {
        clearTimeout(slideTimer);
        slideTimer = undefined;
        discardPreload();
      } else {
        if (slideTimer === undefined) scheduleSlide();
        preloadNext();
      }
    }
  }

  /** Drops the deck, every timer and every ObjectURL. Safe to call more than once. */
  function reset(): void {
    epoch += 1;
    advancing = false;
    loads.abort();
    loads = new AbortController();
    clearSlideTimers();
    clearTimeout(retireTimer);
    retireTimer = undefined;
    discardPreload();
    revokeSlot(0);
    revokeSlot(1);
    deck = null;
    currentIndex = 0;
    view = INITIAL_VIEW;
    deps.onChange(view);
  }

  return { applyDeck, reset };
}
