"use client";

// Zero-token Deck Preview (FLW-004, NFR-001): it reads the preview route only and draws no code.
import { useEffect, useRef, useState } from "react";

import { useHydrated } from "@/components/access/ui";
import { describe, request } from "@/components/catalog/admin/api";
import { ReviewerAvatar } from "@/components/reviews/ReviewerAvatar";
import { Badge, Button, errorTextClass, Skeleton, surfaceCardClass } from "@/components/ui";
import type { getDeckPreview } from "@/modules/promotion/deck-service";

import { confirmed, removedCoHost, signedOut } from "./admin-session";

type Preview = Awaited<ReturnType<typeof getDeckPreview>>;
type Slide = Preview["slides"][number];

const REASONS = { NOT_MAKEABLE: "Not Makeable", NO_HERO_PHOTO: "No cover photo" } as const;

/** A crossed-out box, deliberately without finder patterns, so that no scanner reads it as a code. */
function QrPlaceholder() {
  return (
    <figure data-testid="qr-placeholder" className="flex items-center gap-3">
      <svg aria-hidden="true" viewBox="0 0 64 64" className="h-16 w-16 shrink-0 text-ink-muted" fill="none" stroke="currentColor" strokeWidth="2">
        <rect x="2" y="2" width="60" height="60" rx="8" strokeDasharray="6 4" />
        <path d="M16 16l32 32M48 16L16 48" />
      </svg>
      <figcaption className="min-w-0 text-xs text-ink-muted">
        QR Placeholder — live Rolling QR codes are generated only on paired displays
      </figcaption>
    </figure>
  );
}

const ratingText = ({ averageRating, reviewCount }: Slide["aggregateRating"]) =>
  averageRating === null || reviewCount === 0 ? "Be the first to rate!" : `${averageRating.toFixed(1)} ★ (${reviewCount})`;

function SlideCard({ slide, position }: { slide: Slide; position: number }) {
  return (
    <li data-testid="preview-slide" className="space-y-2 py-3">
      {/* eslint-disable-next-line @next/next/no-img-element -- gated, pre-sized derivative (ADR-003) */}
      <img src={slide.heroPhoto.thumbUrl} alt={slide.name} loading="lazy" className="aspect-[4/3] w-full rounded-lg bg-surface-raised object-cover lg:aspect-[2/1]" />
      <h3 className="font-semibold wrap-anywhere">
        <span className="mr-2 text-ink-muted">{position}.</span>
        <bdi>{slide.name}</bdi>
      </h3>
      {slide.isPinned && <Badge>Pinned</Badge>}
      {slide.keyIngredients.length > 0 && (
        <ul aria-label="Key ingredients" className="flex flex-wrap gap-1">
          {slide.keyIngredients.map((ingredient, index) => (
            <li key={index} className="max-w-full">
              <Badge>
                <bdi>{ingredient}</bdi>
              </Badge>
            </li>
          ))}
        </ul>
      )}
      <p className="text-sm text-accent-2">{ratingText(slide.aggregateRating)}</p>
      {slide.highRaterComments.length > 0 && (
        <ul aria-label="High-Rater Comments" className="space-y-2">
          {slide.highRaterComments.map((comment) => (
            <li key={comment.reviewId} className="flex gap-2">
              <ReviewerAvatar avatarUrl={comment.authorAvatarUrl} displayName={comment.authorDisplayName} />
              <div className="min-w-0 text-sm">
                <p className="text-ink-muted wrap-anywhere">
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

export function PromotionDeckPreview({
  version,
  onSignedOut,
  onRemoved,
}: {
  version: number;
  onSignedOut: () => void;
  onRemoved: () => void;
}) {
  const hydrated = useHydrated();
  const [refresh, setRefresh] = useState(0);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loaded, setLoaded] = useState<string | null>(null);
  const key = `${version}.${refresh}`;
  const notifySignedOut = useRef(onSignedOut);
  const notifyRemoved = useRef(onRemoved);
  useEffect(() => {
    notifySignedOut.current = onSignedOut;
    notifyRemoved.current = onRemoved;
  });

  useEffect(() => {
    let stale = false;
    void request<Preview>("/api/v1/promotion/preview").then(async (response) => {
      const result = await confirmed(response);
      // Even a superseded answer counts: the refusal is about this account.
      if (!result.ok && removedCoHost(result)) return notifyRemoved.current();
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
      className={`space-y-3 ${surfaceCardClass} min-w-0 lg:sticky lg:top-4 lg:max-h-[calc(100dvh-2rem)] lg:overflow-y-auto`}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 id="preview-heading" className="text-lg font-semibold">
          Deck preview
        </h2>
        <Button disabled={!hydrated || loading} onClick={() => setRefresh((n) => n + 1)}>
          Refresh preview
        </Button>
      </div>
      <p className="text-sm text-ink-muted">Shows the saved settings.</p>
      {loading && (
        <div aria-busy="true" className="space-y-3">
          <p role="status">Loading preview…</p>
          {!preview && <Skeleton className="h-40" />}
        </div>
      )}
      {error && (
        <p role="alert" className={errorTextClass}>
          Could not load the preview. {error}
          {preview && " The preview below may be out of date."}
        </p>
      )}
      {preview && (
        <>
          <p className="flex flex-wrap gap-2">
            <Badge tone="ready">
              {count} eligible {count === 1 ? "slide" : "slides"}
            </Badge>
            <Badge>{preview.excludedCount} excluded</Badge>
          </p>
          {preview.ineligiblePinnedCocktails.length > 0 && (
            <div
              role="region"
              aria-label="Ineligible pinned cocktails"
              className="space-y-2 rounded-lg border border-warn-border bg-warn-tint p-3"
            >
              <h3 className="font-semibold text-accent-2">Ineligible pinned cocktails</h3>
              <ul className="space-y-2">
                {preview.ineligiblePinnedCocktails.map((item) => (
                  <li key={item.cocktailId} className="space-y-1">
                    <p className="wrap-anywhere">
                      <bdi>{item.name}</bdi> <span className="text-ink-muted">(#{item.pinOrder + 1})</span>
                    </p>
                    <p className="flex flex-wrap gap-2">
                      {item.reasons.map((reason) => (
                        <Badge key={reason} tone="warn">
                          {REASONS[reason]}
                        </Badge>
                      ))}
                    </p>
                  </li>
                ))}
              </ul>
              <p className="text-sm">
                Saved pins stay active and appear automatically once all required ingredients are In Stock and a cover photo
                is set.
              </p>
            </div>
          )}
          {preview.slides.length === 0 ? (
            <div data-testid="preview-standby" className="space-y-3 rounded-lg bg-bg p-4 text-center">
              <p className="text-xl font-semibold">Welcome to the Home Bar</p>
              <p className="text-sm text-ink-muted">
                Paired displays show this standby screen until a Makeable Cocktail has a cover photo.
              </p>
              <div className="flex justify-center text-left">
                <QrPlaceholder />
              </div>
            </div>
          ) : (
            <ol aria-label="Slides in rotation order" className="divide-y divide-border-subtle">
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
