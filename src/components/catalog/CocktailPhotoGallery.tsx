"use client";

import { useRef, useState } from "react";

import { useHydrated } from "@/components/access/ui";

import { GlassPlaceholder } from "./CocktailCard";
import type { CocktailDetail } from "./types";

const SWIPE_PX = 48;
const arrow =
  "absolute top-1/2 inline-flex size-11 -translate-y-1/2 items-center justify-center rounded-full bg-neutral-950/80 text-2xl disabled:opacity-50";

/** `photos` arrive Hero first. */
export function CocktailPhotoGallery({ name, photos }: { name: string; photos: CocktailDetail["photos"] }) {
  const hydrated = useHydrated();
  const [index, setIndex] = useState(0);
  const touchX = useRef<number | null>(null);
  const many = photos.length > 1;
  const active = photos[Math.min(index, photos.length - 1)];
  const step = (by: number) => setIndex((current) => (current + by + photos.length) % photos.length);

  return (
    <div className="min-w-0 space-y-2">
      <div
        className="relative aspect-[4/3] w-full overflow-hidden rounded-xl bg-neutral-900"
        onTouchStart={(event) => (touchX.current = event.touches[0]!.clientX)}
        onTouchEnd={(event) => {
          if (!many || touchX.current === null) return;
          const moved = event.changedTouches[0]!.clientX - touchX.current;
          if (Math.abs(moved) > SWIPE_PX) step(moved < 0 ? 1 : -1);
          touchX.current = null;
        }}
      >
        {active ? (
          // eslint-disable-next-line @next/next/no-img-element -- gated, pre-sized derivative (ADR-003)
          <img
            key={active.id}
            src={active.variants.detail.url}
            width={active.variants.detail.width}
            height={active.variants.detail.height}
            alt={active.altText ?? name}
            loading="eager"
            fetchPriority="high"
            className="h-full w-full object-contain"
          />
        ) : (
          <GlassPlaceholder />
        )}
        {many && (
          <>
            <button type="button" aria-label="Previous photo" disabled={!hydrated} onClick={() => step(-1)} className={`${arrow} left-2`}>
              ‹
            </button>
            <button type="button" aria-label="Next photo" disabled={!hydrated} onClick={() => step(1)} className={`${arrow} right-2`}>
              ›
            </button>
          </>
        )}
      </div>
      {many && (
        <ul aria-label="Photos" className="flex max-w-full gap-2 overflow-x-auto pb-1">
          {photos.map((photo, position) => (
            <li key={photo.id} className="shrink-0">
              <button
                type="button"
                aria-label={`Show photo ${position + 1} of ${photos.length}`}
                aria-current={photo.id === active?.id ? "true" : undefined}
                disabled={!hydrated}
                onClick={() => setIndex(position)}
                className={`block size-16 overflow-hidden rounded-lg border-2 ${
                  photo.id === active?.id ? "border-amber-400" : "border-transparent"
                }`}
              >
                {/* eslint-disable-next-line @next/next/no-img-element -- gated, pre-sized derivative */}
                <img
                  src={photo.variants.thumb.url}
                  width={photo.variants.thumb.width}
                  height={photo.variants.thumb.height}
                  alt=""
                  loading="lazy"
                  decoding="async"
                  className="h-full w-full object-cover"
                />
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
