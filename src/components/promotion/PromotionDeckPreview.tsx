"use client";

// Zero-token Deck Preview (FLW-004, NFR-001): it reads the preview route only and draws no code.
import { useEffect, useRef, useState } from "react";

import { buttonSecondary, cardClass, errorClass, useHydrated } from "@/components/access/ui";
import { describe, request } from "@/components/catalog/admin/api";
import { ReviewerAvatar } from "@/components/reviews/ReviewerAvatar";
import type { getDeckPreview } from "@/modules/promotion/deck-service";

import { signedOut } from "./admin-session";

type Preview = Awaited<ReturnType<typeof getDeckPreview>>;
type Slide = Preview["slides"][number];

const pill = "inline-flex max-w-full rounded-xl border px-2 py-0.5 text-xs wrap-anywhere";
const amberPill = `${pill} border-amber-500 text-amber-300`;
const REASONS = { NOT_MAKEABLE: "Not Makeable", NO_HERO_PHOTO: "No cover photo" } as const;

/** A crossed-out box, deliberately without finder patterns, so that no scanner reads it as a code. */
function QrPlaceholder() {
  return (
    <figure data-testid="qr-placeholder" className="flex items-center gap-3">
      <svg aria-hidden="true" viewBox="0 0 64 64" className="h-16 w-16 shrink-0 text-neutral-500" fill="none" stroke="currentColor" strokeWidth="2">
        <rect x="2" y="2" width="60" height="60" rx="8" strokeDasharray="6 4" />
        <path d="M16 16l32 32M48 16L16 48" />
      </svg>
      <figcaption className="min-w-0 text-xs text-neutral-400">
        QR Placeholder — live Rolling QR codes are generated only on paired displays
      </figcaption>
    </figure>
  );
}

const ratingText = ({ averageRating, reviewCount }: Slide["aggregateRating"]) =>
  averageRating === null || reviewCount === 0 ? "Be the first to rate!" : `${averageRating.toFixed(1)} ★ (${reviewCount})`;

function SlideCard({ slide, position }: { slide: Slide; position: number }) {
  return (
    <li data-testid="preview-slide" className="space-y-2 rounded-lg border border-neutral-700 bg-neutral-900 p-3">
      {/* eslint-disable-next-line @next/next/no-img-element -- gated, pre-sized derivative (ADR-003) */}
      <img src={slide.heroPhoto.thumbUrl} alt={slide.name} loading="lazy" className="aspect-[4/3] w-full rounded-lg bg-neutral-800 object-cover lg:aspect-[2/1]" />
      <h3 className="font-semibold wrap-anywhere">
        <span className="mr-2 text-neutral-400">{position}.</span>
        <bdi>{slide.name}</bdi>
      </h3>
      {slide.isPinned && <span className={`${pill} border-sky-400 text-sky-300`}>Pinned</span>}
      {slide.keyIngredients.length > 0 && (
        <ul aria-label="Key ingredients" className="flex flex-wrap gap-1">
          {slide.keyIngredients.map((ingredient, index) => (
            <li key={index} className={`${pill} border-neutral-600`}>
              <bdi>{ingredient}</bdi>
            </li>
          ))}
        </ul>
      )}
      <p className="text-sm text-amber-300">{ratingText(slide.aggregateRating)}</p>
      {slide.highRaterComments.length > 0 && (
        <ul aria-label="High-Rater Comments" className="space-y-2">
          {slide.highRaterComments.map((comment) => (
            <li key={comment.reviewId} className="flex gap-2">
              <ReviewerAvatar avatarUrl={comment.authorAvatarUrl} displayName={comment.authorDisplayName} />
              <div className="min-w-0 text-sm">
                <p className="text-neutral-400 wrap-anywhere">
                  <bdi>{comment.authorDisplayName}</bdi> · {comment.rating.toFixed(1)} ★
                </p>
                <p className="line-clamp-4 whitespace-pre-wrap wrap-anywhere">
                  <bdi>{comment.comment}</bdi>
                </p>
              </div>
            </li>
          ))}
        </ul>
      )}
      <QrPlaceholder />
    </li>
  );
}

export function PromotionDeckPreview({ version, onSignedOut }: { version: number; onSignedOut: () => void }) {
  const hydrated = useHydrated();
  const [refresh, setRefresh] = useState(0);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loaded, setLoaded] = useState<string | null>(null);
  const key = `${version}.${refresh}`;
  const notifySignedOut = useRef(onSignedOut);
  useEffect(() => {
    notifySignedOut.current = onSignedOut;
  });

  useEffect(() => {
    let stale = false;
    void request<Preview>("/api/v1/promotion/preview").then((result) => {
      if (stale) return;
      setLoaded(key);
      if (!result.ok) {
        if (signedOut(result)) notifySignedOut.current();
        return setError(describe(result));
      }
      const { data } = result;
      // A preview must never carry a Rolling QR Token; one that does is not shown at all.
      if (data.standbyQrUrl !== null || data.qrTokenExpiresAt !== null || data.slides.some((s) => s.qrUrl !== null)) {
        setPreview(null);
        return setError("The preview response was not safe to show.");
      }
      setError(null);
      setPreview(data);
    });
    return () => {
      stale = true;
    };
  }, [key]);

  const loading = loaded !== key;
  const count = preview?.eligibleCount ?? 0;

  return (
    <section
      aria-labelledby="preview-heading"
      className={`${cardClass} min-w-0 lg:sticky lg:top-4 lg:max-h-[calc(100dvh-2rem)] lg:overflow-y-auto`}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 id="preview-heading" className="text-lg font-semibold">
          Deck preview
        </h2>
        <button type="button" className={buttonSecondary} disabled={!hydrated || loading} onClick={() => setRefresh((n) => n + 1)}>
          Refresh preview
        </button>
      </div>
      <p className="text-sm text-neutral-400">Shows the saved settings.</p>
      {loading && <p role="status">Loading preview…</p>}
      {error && (
        <p role="alert" className={errorClass}>
          Could not load the preview. {error}
          {preview && " The preview below may be out of date."}
        </p>
      )}
      {preview && (
        <>
          <p className="flex flex-wrap gap-2">
            <span className={`${pill} border-emerald-500 text-emerald-300`}>
              {count} eligible {count === 1 ? "slide" : "slides"}
            </span>
            <span className={`${pill} border-neutral-600`}>{preview.excludedCount} excluded</span>
          </p>
          {preview.ineligiblePinnedCocktails.length > 0 && (
            <div
              role="region"
              aria-label="Ineligible pinned cocktails"
              className="space-y-2 rounded-lg border border-amber-500 bg-amber-950 p-3"
            >
              <h3 className="font-semibold text-amber-200">Ineligible pinned cocktails</h3>
              <ul className="space-y-2">
                {preview.ineligiblePinnedCocktails.map((item) => (
                  <li key={item.cocktailId} className="space-y-1">
                    <p className="wrap-anywhere">
                      <bdi>{item.name}</bdi> <span className="text-neutral-300">(#{item.pinOrder + 1})</span>
                    </p>
                    <p className="flex flex-wrap gap-2">
                      {item.reasons.map((reason) => (
                        <span key={reason} className={amberPill}>
                          {REASONS[reason]}
                        </span>
                      ))}
                    </p>
                  </li>
                ))}
              </ul>
              <p className="text-sm text-amber-100">
                Saved pins stay active and appear automatically once all required ingredients are In Stock and a cover photo
                is set.
              </p>
            </div>
          )}
          {preview.slides.length === 0 ? (
            <div data-testid="preview-standby" className="space-y-3 rounded-lg border border-neutral-700 bg-neutral-950 p-4 text-center">
              <p className="text-xl font-semibold">Welcome to the Home Bar</p>
              <p className="text-sm text-neutral-400">
                Paired displays show this standby screen until a Makeable Cocktail has a cover photo.
              </p>
              <div className="flex justify-center text-left">
                <QrPlaceholder />
              </div>
            </div>
          ) : (
            <ol aria-label="Slides in rotation order" className="space-y-3">
              {preview.slides.map((slide, index) => (
                <SlideCard key={slide.cocktailId} slide={slide} position={index + 1} />
              ))}
            </ol>
          )}
        </>
      )}
    </section>
  );
}
