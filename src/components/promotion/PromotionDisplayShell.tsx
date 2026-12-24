"use client";

import { useCallback, useEffect, useRef, useState } from "react";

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

export function PromotionDisplayShell({ initialPaired }: { initialPaired: boolean }) {
  const [engineStarted, setEngineStarted] = useState(initialPaired);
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
      void controller.start();
      setRuntime(controller.getState());
      setEngineStarted(true);
    };
    startRef.current = () => void start();
    if (initialPaired) void start();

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
    <div className="relative h-full w-full" data-runtime-status={runtimeStatus}>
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
              <p className="text-4xl font-semibold text-amber-300">{HOUSE_CODE_PROMPT}</p>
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
      <p role="status" className="absolute top-4 right-4 rounded-full bg-black/80 px-4 py-2 text-lg text-amber-200">
        Reconnecting...
      </p>
    );
  }
  if (status !== "DegradedOfflineQrValid") return null;
  return (
    <p role="status" className="absolute top-4 right-4 h-4 w-4 rounded-full bg-amber-400 ring-4 ring-black/70">
      <span className="sr-only">Offline</span>
    </p>
  );
}

function Standby({ title, subtitle, children }: { title: string; subtitle?: string; children?: React.ReactNode }) {
  return (
    <section className="flex h-full w-full flex-col items-center justify-center gap-[3vh] bg-neutral-950 p-[4vmin] text-center">
      <h1 className="text-5xl font-semibold lg:text-7xl">{title}</h1>
      {subtitle && <p className="text-2xl text-neutral-300 lg:text-4xl">{subtitle}</p>}
      {children}
    </section>
  );
}

function Slide({ slot, qrExpired }: { slot: SlotView; qrExpired: boolean }) {
  const { slide } = slot;
  const { averageRating, reviewCount } = slide.aggregateRating;
  const comment = slide.highRaterComments[slot.commentIndex] ?? slide.highRaterComments[0];
  const avatar = comment?.authorAvatarUrl ? slot.avatars[comment.authorAvatarUrl] : undefined;

  return (
    <article className="flex h-full w-full flex-col landscape:flex-row">
      <div className="h-[40%] w-full shrink-0 landscape:h-full landscape:w-1/2">
        {/* eslint-disable-next-line @next/next/no-img-element -- a local ObjectURL of the gated derivative */}
        <img src={slot.heroUrl} alt={slide.name} className="h-full w-full object-cover" />
      </div>
      <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-[2vh] p-[4vmin]">
        <h2
          className={`line-clamp-3 shrink-0 leading-tight font-semibold break-words ${
            slide.name.length > 60 ? "text-3xl lg:text-5xl" : "text-4xl lg:text-6xl"
          }`}
        >
          {slide.name}
        </h2>
        {slide.description && (
          <p className="line-clamp-3 shrink-0 text-xl text-neutral-300 lg:text-3xl">{slide.description}</p>
        )}
        <ul className="flex shrink-0 flex-wrap gap-2">
          {slide.keyIngredients.slice(0, 6).map((ingredient) => (
            <li key={ingredient} className="rounded-full bg-neutral-800 px-4 py-1 text-lg lg:text-2xl">
              {ingredient}
            </li>
          ))}
        </ul>
        <p className="shrink-0 text-2xl font-semibold text-amber-300 lg:text-4xl">
          {reviewCount > 0 && averageRating !== null
            ? `${averageRating.toFixed(1)} ★ (${reviewCount})`
            : "Be the first to rate!"}
        </p>
        <div className="min-h-0 flex-1 overflow-hidden">
          {comment && (
            <figure data-testid="comment-card" className="rounded-2xl bg-neutral-900 p-[2vmin]">
              <figcaption className="flex items-center gap-4 text-xl lg:text-2xl">
                {avatar ? (
                  // eslint-disable-next-line @next/next/no-img-element -- a local ObjectURL of the gated avatar
                  <img src={avatar} alt="" className="h-14 w-14 shrink-0 rounded-full object-cover" />
                ) : (
                  <span
                    aria-hidden="true"
                    data-testid="avatar-initials"
                    className="flex h-14 w-14 shrink-0 items-center justify-center overflow-hidden rounded-full bg-amber-800 font-semibold [unicode-bidi:isolate]"
                  >
                    {computeInitials(comment.authorDisplayName)}
                  </span>
                )}
                <span className="min-w-0 truncate font-semibold [unicode-bidi:isolate]">
                  {comment.authorDisplayName}
                </span>
                <span className="ml-auto shrink-0 text-amber-300">{comment.rating.toFixed(1)} ★</span>
              </figcaption>
              <blockquote className="mt-3 line-clamp-3 text-xl break-words text-neutral-100 lg:text-3xl">
                {comment.comment}
              </blockquote>
            </figure>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-6 rounded-3xl bg-white p-3 text-neutral-950">
          {qrExpired || !slide.qrUrl ? (
            <p className="w-full py-8 text-center text-3xl font-semibold lg:text-4xl">{HOUSE_CODE_PROMPT}</p>
          ) : (
            <>
              <QrCodeSvg value={slide.qrUrl} label="Recipe and menu QR code" className="h-[28vh] w-[28vh] shrink-0" />
              <p className="text-2xl font-semibold lg:text-4xl">Scan for recipe &amp; menu</p>
            </>
          )}
        </div>
      </div>
    </article>
  );
}
