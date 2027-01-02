"use client";

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";

import { defaultOfflineStore } from "@/modules/promotion/client/offline-store";
import {
  createPromotionPollingController,
  type DisplayClientRuntimeState,
  type PromotionPollingController,
} from "@/modules/promotion/client/polling";
import { computeInitials } from "./display-initials";
import { registerDisplayShell } from "./display-shell-cache";
import { createSlideshow, INITIAL_VIEW, type SlideshowView, type SlotView } from "./display-slideshow";
import { PairingScreen } from "./PairingScreen";
import { QrCodeSvg } from "./QrCodeSvg";
import { fitSlide } from "./slide-layout";

const INITIAL_RUNTIME: DisplayClientRuntimeState = {
  runtimeStatus: "Unpaired",
  isBooting: true,
  cachedDeck: null,
  etag: null,
  qrVisible: false,
  backwardClockJumpDetected: false,
  backoffStep: 0,
};

const HOUSE_CODE_PROMPT = "Ask a host for the House Code";

/**
 * Set while this document has a paired engine. The error boundary's retry remounts the shell with the same
 * `initialPaired`, which is stale on a display that paired after the page loaded: it would show the pairing
 * screen, wiping the cache of a display that is still paired.
 */
let pairedInDocument = false;

export function PromotionDisplayShell({ initialPaired }: { initialPaired: boolean }) {
  const [engineStarted, setEngineStarted] = useState(() => initialPaired || pairedInDocument);
  const [runtime, setRuntime] = useState(INITIAL_RUNTIME);
  const [view, setView] = useState<SlideshowView>(INITIAL_VIEW);
  const startRef = useRef<() => void>(() => {});

  useEffect(() => {
    let disposed = false;
    /** Settles when the wipe of an unpair has finished; a restart must not begin before it. */
    let unpairWipe: Promise<void> | null = null;
    let unpairWiped = () => {};
    const shell = registerDisplayShell();

    const controller: PromotionPollingController = createPromotionPollingController({
      revokeObjectUrls: () => slideshow.reset(),
      onStateChange: (state) => {
        if (state.runtimeStatus === "Unpaired" && !state.isBooting) {
          pairedInDocument = false;
          unpairWipe ??= new Promise<void>((resolve) => {
            unpairWiped = resolve;
          });
        }
        // Only a real 200 or 304 reaches ActiveOnline. An unchanged 304 emits no state, so this runs on
        // each 200 and on a change of status, not on every check-in.
        if (state.runtimeStatus === "ActiveOnline") shell.cacheShell();
        setRuntime(state);
      },
      onDeckUpdated: (deck) => slideshow.applyDeck(deck),
      onUnpaired: () => unpairWiped(),
    });
    const slideshow = createSlideshow({
      loadMedia: (url, signal) =>
        defaultOfflineStore.getCachedMediaBlob(url, {
          signal,
          onAuthWipeRequired: (code) => void controller.handleExternalStatusCode(401, code),
        }),
      onTransition: () => void controller.evaluateNow(),
      onChange: (next) => {
        if (!disposed) setView(next);
      },
    });

    const start = async () => {
      await unpairWipe;
      unpairWipe = null;
      if (disposed) return;
      pairedInDocument = true;
      void controller.start();
      setRuntime(controller.getState());
      setEngineStarted(true);
    };
    startRef.current = () => void start();
    if (initialPaired || pairedInDocument) void start();

    return () => {
      disposed = true;
      controller.destroy();
      slideshow.reset();
    };
  }, [initialPaired]);

  const onPaired = useCallback(() => startRef.current(), []);

  const { runtimeStatus, isBooting } = runtime;
  if (!engineStarted || (!isBooting && runtimeStatus === "Unpaired")) return <PairingScreen onPaired={onPaired} />;
  if (runtimeStatus === "OfflineCutoffWiped") return <Standby title="Home Bar — Reconnecting..." />;
  if (isBooting || view.mode === "idle") return <Standby title="Home Bar" />;

  const qrExpired = runtimeStatus === "DegradedOfflineQrExpired" || !runtime.qrVisible;
  return (
    <div className="relative h-full w-full bg-bg text-ink" data-runtime-status={runtimeStatus}>
      {([0, 1] as const).map((index) => {
        const slot = view.slots[index];
        const active = view.mode === "slides" && view.activeSlot === index;
        return (
          <div
            key={index}
            data-testid={`slot-${index}`}
            data-active={active}
            aria-hidden={!active}
            className={`absolute inset-0 transition-opacity duration-500 ${active ? "opacity-100" : "opacity-0"}`}
          >
            {slot && <Slide slot={slot} qrExpired={qrExpired} />}
          </div>
        );
      })}
      {view.mode === "standby" && (
        <div className="absolute inset-0">
          <Standby title="Home Bar" subtitle="Ask a host or scan to explore the bar menu">
            {qrExpired || !view.standbyQrUrl ? (
              <p className="text-4xl font-semibold text-accent-2">{HOUSE_CODE_PROMPT}</p>
            ) : (
              <div className="h-[min(44vh,70vw)] w-[min(44vh,70vw)] overflow-hidden rounded-3xl bg-white">
                <QrCodeSvg value={view.standbyQrUrl} label="Bar menu QR code" className="h-full w-full" />
              </div>
            )}
          </Standby>
        </div>
      )}
      <ConnectionIndicator status={runtimeStatus} />
    </div>
  );
}

function ConnectionIndicator({ status }: { status: DisplayClientRuntimeState["runtimeStatus"] }) {
  if (status === "DegradedOfflineQrExpired") {
    return (
      <p role="status" className="absolute top-4 right-4 rounded-full bg-bg/80 px-4 py-2 text-lg text-accent-2">
        Reconnecting...
      </p>
    );
  }
  if (status !== "DegradedOfflineQrValid") return null;
  return (
    <p role="status" className="absolute top-4 right-4 h-4 w-4 rounded-full bg-accent-2 ring-4 ring-bg/70">
      <span className="sr-only">Offline</span>
    </p>
  );
}

function Standby({ title, subtitle, children }: { title: string; subtitle?: string; children?: React.ReactNode }) {
  return (
    <section className="flex h-full w-full flex-col items-center justify-center gap-[3vh] bg-bg p-[4vmin] text-center">
      <h1 className="text-5xl font-semibold lg:text-7xl">{title}</h1>
      {subtitle && <p className="text-2xl text-ink-muted lg:text-4xl">{subtitle}</p>}
      {children}
    </section>
  );
}

function Slide({ slot, qrExpired }: { slot: SlotView; qrExpired: boolean }) {
  const { slide } = slot;
  const { averageRating, reviewCount } = slide.aggregateRating;
  const comment = slide.highRaterComments[slot.commentIndex] ?? slide.highRaterComments[0];
  const avatar = comment?.authorAvatarUrl ? slot.avatars[comment.authorAvatarUrl] : undefined;
  // Past 40 characters a name can wrap to three lines, so it drops a type size and the description and
  // comment give up lines (issue #114). Past 80 it drops again, to stay within three lines in wide
  // sans-serif fonts such as DejaVu Sans, the usual Linux fallback.
  const longName = slide.name.length > 40;
  const hugeName = slide.name.length > 80;
  // More than 80 characters of badges is a rough sign of extra rows; shorter lists can wrap too.
  const manyBadges = slide.keyIngredients.slice(0, 6).join("").length > 80;
  // Past 30 characters such a name can itself take three lines there, so it steps down too.
  const crowdedName = !longName && manyBadges && slide.name.length > 30;
  // Without a comment the description has the room for five lines; `fitSlide` takes back what does not fit.
  const descriptionClamp = !comment
    ? "line-clamp-5"
    : longName
      ? "line-clamp-2"
      : manyBadges
        ? "landscape:line-clamp-2 portrait:line-clamp-3"
        : "line-clamp-3";
  const commentClamp = longName
    ? `${manyBadges ? "landscape:line-clamp-1" : "landscape:line-clamp-2"} portrait:line-clamp-4`
    : manyBadges
      ? "landscape:line-clamp-2 portrait:line-clamp-3"
      : "line-clamp-3";

  const slideRef = useRef<HTMLElement>(null);
  // Before paint, after every change of content. The inactive slot is laid out too, so it is fitted before it fades in.
  useLayoutEffect(() => {
    if (slideRef.current) fitSlide(slideRef.current);
  });
  // The article's size is the slot's, never its content's, so fitting cannot set the observer off again.
  useLayoutEffect(() => {
    const element = slideRef.current;
    if (!element) return;
    const observer = new ResizeObserver(() => fitSlide(element));
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  // In landscape every text size, the avatar and the fixed gaps follow the screen: `--u` is `min(1vh, 0.5625vw)`,
  // 1/100 of a 16:9 screen's height, or less where the panel is narrower (4:3), so 720p and 540p lay out like 1080p.
  return (
    <article ref={slideRef} className="flex h-full w-full flex-col landscape:flex-row landscape:[--spacing:calc(var(--u)*0.37037)] landscape:[--u:min(1vh,0.5625vw)]">
      <div className="min-h-0 w-full flex-1 portrait:min-h-[32vh] landscape:h-full landscape:w-1/2 landscape:flex-none">
        {/* eslint-disable-next-line @next/next/no-img-element -- a local ObjectURL of the gated derivative */}
        <img src={slot.heroUrl} alt={slide.name} className="h-full w-full object-cover" />
      </div>
      <div data-fit="info" className="flex min-h-0 min-w-0 flex-col gap-[1.5vh] p-[4vmin] landscape:flex-1">
        {/* Without a comment, the identity block sits midway between the top and the QR card. */}
        <div className={`flex shrink-0 flex-col gap-[1.5vh] ${comment ? "" : "my-auto"}`}>
          <h2
            data-fit="name"
            className={`line-clamp-3 shrink-0 leading-tight font-semibold break-words ${
              hugeName
                ? "portrait:text-2xl portrait:lg:text-4xl landscape:text-[length:calc(var(--u)*3)]"
                : longName
                  ? "portrait:text-3xl portrait:lg:text-5xl landscape:text-[length:calc(var(--u)*4.2)]"
                  : crowdedName
                    ? "portrait:text-4xl portrait:lg:text-6xl landscape:text-[length:calc(var(--u)*4.2)]"
                    : "portrait:text-4xl portrait:lg:text-6xl landscape:text-[length:calc(var(--u)*5.556)]"
            }`}
          >
            {slide.name}
          </h2>
          {slide.description && (
            <p
              data-fit="description"
              className={`shrink-0 break-words text-ink-muted portrait:text-xl portrait:lg:text-3xl landscape:text-[length:calc(var(--u)*2.778)] landscape:leading-[1.2] ${descriptionClamp}`}
            >
              {slide.description}
            </p>
          )}
          {/* At most three rows of badges, each no wider than the panel. */}
          <ul data-fit="badges" data-total={slide.keyIngredients.length} className="flex max-h-[calc(3lh+10*var(--spacing))] shrink-0 flex-wrap gap-2 overflow-hidden portrait:text-lg portrait:lg:text-2xl landscape:text-[length:calc(var(--u)*2.222)] landscape:leading-[1.333]">
            {slide.keyIngredients.slice(0, 6).map((ingredient) => (
              <li key={ingredient} className="max-w-full truncate rounded-full bg-surface-raised px-4 py-1">
                {ingredient}
              </li>
            ))}
            {/* Filled and shown by `fitSlide` when the badges need more than three rows. */}
            <li data-fit="more" data-testid="ingredients-more" hidden className="rounded-full bg-surface-raised px-4 py-1" />
          </ul>
          <p className="shrink-0 font-semibold text-accent-2 tabular-nums portrait:text-2xl portrait:lg:text-4xl landscape:text-[length:calc(var(--u)*3.333)] landscape:leading-[1.111]">
            {reviewCount > 0 && averageRating !== null
              ? `${averageRating.toFixed(1)} ★ (${reviewCount})`
              : "Be the first to rate!"}
          </p>
        </div>
        <div
          className={`flex flex-col gap-[1.5vh] ${
            comment
              ? "portrait:shrink-0 portrait:md:flex-row portrait:md:items-start landscape:min-h-0 landscape:flex-1"
              : "shrink-0"
          }`}
        >
          {/* When space runs out the comment gives way, never the QR card below it. */}
          {comment && (
            <div className="min-w-0 portrait:md:flex-1 landscape:min-h-0 landscape:flex-1 landscape:overflow-hidden">
              <figure data-fit="comment" data-testid="comment-card" className="rounded-2xl bg-surface p-[2vmin] ring-1 ring-border-subtle ring-inset">
                <figcaption className="flex items-center gap-4 portrait:text-xl portrait:lg:text-2xl landscape:text-[length:calc(var(--u)*2.222)] landscape:leading-[1.333]">
                  {avatar ? (
                    // eslint-disable-next-line @next/next/no-img-element -- a local ObjectURL of the gated avatar
                    <img src={avatar} alt="" className="h-14 w-14 shrink-0 rounded-full object-cover" />
                  ) : (
                    <span
                      aria-hidden="true"
                      data-testid="avatar-initials"
                      className="flex h-14 w-14 shrink-0 items-center justify-center overflow-hidden rounded-full bg-surface-pressed font-semibold [unicode-bidi:isolate]"
                    >
                      {computeInitials(comment.authorDisplayName)}
                    </span>
                  )}
                  <span className="min-w-0 truncate font-semibold [unicode-bidi:isolate]">
                    {comment.authorDisplayName}
                  </span>
                  <span className="ml-auto shrink-0 text-accent-2 tabular-nums">{comment.rating.toFixed(1)} ★</span>
                </figcaption>
                <blockquote
                  data-fit="quote"
                  className={`mt-3 break-words text-ink portrait:text-xl portrait:lg:text-3xl landscape:text-[length:calc(var(--u)*2.778)] landscape:leading-[1.2] ${commentClamp}`}
                >
                  {comment.comment}
                </blockquote>
              </figure>
            </div>
          )}
          <div
            data-fit="qr"
            data-testid="qr-card"
            className={`flex shrink-0 items-center gap-6 overflow-hidden rounded-3xl bg-white p-3 text-bg ${
              comment ? "portrait:md:w-[calc(28vh+1.5rem)] portrait:md:flex-col portrait:md:gap-2 portrait:md:text-center" : ""
            }`}
          >
            {qrExpired || !slide.qrUrl ? (
              <p className="w-full py-8 text-center font-semibold portrait:text-3xl portrait:lg:text-4xl landscape:text-[length:calc(var(--u)*3.333)] landscape:leading-[1.111]">{HOUSE_CODE_PROMPT}</p>
            ) : (
              <>
                <QrCodeSvg value={slide.qrUrl} label="Recipe and menu QR code" className="h-[28vh] w-[28vh] shrink-0" />
                <p className="font-semibold portrait:text-2xl portrait:lg:text-4xl landscape:text-[length:calc(var(--u)*3.333)] landscape:leading-[1.111]">
                  {!comment && reviewCount === 0 ? "Scan for recipe & rating" : "Scan for recipe & menu"}
                </p>
              </>
            )}
          </div>
        </div>
      </div>
    </article>
  );
}
