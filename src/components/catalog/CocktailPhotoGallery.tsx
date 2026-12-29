"use client";

import { useRef, useState } from "react";

import { useHydrated } from "@/components/access/ui";
import { ChevronLeftIcon, ChevronRightIcon } from "@/components/ui";

import type { CocktailDetail } from "./types";

const arrow =
  "absolute top-1/2 inline-flex size-11 -translate-y-1/2 items-center justify-center rounded-full bg-bg/80 text-2xl text-ink hover:bg-surface-raised active:bg-surface-pressed focus-visible:outline-2 focus-visible:outline-accent disabled:opacity-50";

/** A swipeable strip of at least one photo; `photos` arrive Hero first. */
export function CocktailPhotoGallery({ name, photos }: { name: string; photos: CocktailDetail["photos"] }) {
  const hydrated = useHydrated();
  const [index, setIndex] = useState(0);
  const strip = useRef<HTMLDivElement>(null);
  // The slide an arrow or dot is scrolling to, so the slides passed on the way do not take the dot.
  const target = useRef<number | null>(null);
  const many = photos.length > 1;

  const show = (next: number) => {
    const track = strip.current;
    if (!track) return;
    const position = (next + photos.length) % photos.length;
    target.current = position;
    setIndex(position);
    // CSS decides whether this is smooth, so reduced motion is respected.
    track.scrollTo({ left: position * track.clientWidth });
  };
  const takeOver = () => {
    target.current = null;
  };

  return (
    <div className="min-w-0 space-y-1">
      <div className="relative">
        <div
          ref={strip}
          data-testid="photo-strip"
          role="group"
          aria-label={`${name} photos`}
          onScroll={(event) => {
            const { scrollLeft, clientWidth } = event.currentTarget;
            if (clientWidth === 0) return;
            if (target.current === null) setIndex(Math.round(scrollLeft / clientWidth));
            else if (Math.abs(scrollLeft - target.current * clientWidth) < 2) takeOver();
          }}
          onPointerDown={takeOver}
          onTouchStart={takeOver}
          onWheel={takeOver}
          onKeyDown={takeOver}
          className="flex w-full snap-x snap-mandatory overflow-x-auto overscroll-x-contain scroll-smooth rounded-xl bg-surface [scrollbar-width:none] focus-visible:outline-2 focus-visible:outline-accent motion-reduce:scroll-auto [&::-webkit-scrollbar]:hidden"
        >
          {photos.map((photo, position) => (
            <div key={photo.id} className="aspect-[4/3] flex-[0_0_100%] snap-start">
              {/* eslint-disable-next-line @next/next/no-img-element -- gated, pre-sized derivative (ADR-003) */}
              <img
                src={photo.variants.detail.url}
                width={photo.variants.detail.width}
                height={photo.variants.detail.height}
                alt={photo.altText ?? name}
                loading={position === 0 ? "eager" : "lazy"}
                fetchPriority={position === 0 ? "high" : undefined}
                decoding={position === 0 ? undefined : "async"}
                className="h-full w-full object-contain"
              />
            </div>
          ))}
        </div>
        {many && (
          <>
            <button type="button" aria-label="Previous photo" disabled={!hydrated} onClick={() => show(index - 1)} className={`${arrow} left-2`}>
              <ChevronLeftIcon />
            </button>
            <button type="button" aria-label="Next photo" disabled={!hydrated} onClick={() => show(index + 1)} className={`${arrow} right-2`}>
              <ChevronRightIcon />
            </button>
          </>
        )}
      </div>
      {many && (
        <ul aria-label="Photos" className="flex flex-wrap justify-center">
          {photos.map((photo, position) => (
            <li key={photo.id}>
              <button
                type="button"
                aria-label={`Show photo ${position + 1} of ${photos.length}`}
                aria-current={position === index ? "true" : undefined}
                disabled={!hydrated}
                onClick={() => show(position)}
                className="inline-flex size-11 items-center justify-center rounded-lg focus-visible:outline-2 focus-visible:outline-accent"
              >
                <span className={`block h-2 rounded-full ${position === index ? "w-5 bg-accent" : "w-2 bg-border-control"}`} />
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
