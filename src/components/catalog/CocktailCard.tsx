import { badgeClasses, Badge, formatRatingValue, StarIcon } from "@/components/ui";

import { AfterLoad } from "./AfterLoad";
import { CatalogCardLink } from "./CatalogCardLink";
import type { CocktailCard as Card, MissingRequiredItem } from "./types";
import { stockLabel, stockTone } from "./styles";

/** A 1-decimal rating with a star icon; screen readers hear "out of 5 stars". */
export function StarRating({ value }: { value: number }) {
  return (
    <span className="whitespace-nowrap tabular-nums">
      {formatRatingValue(value)} <StarIcon className="inline align-[-0.125em]" />
      <span className="sr-only"> out of 5 stars</span>
    </span>
  );
}

export function RatingSummary({ rating: { averageRating, reviewCount } }: { rating: Card["aggregateRating"] }) {
  if (reviewCount === 0 || averageRating === null) return "Be the first to rate!";
  return (
    <>
      <StarRating value={averageRating} /> <span className="tabular-nums">({reviewCount})</span>
    </>
  );
}

export const missingNames = (items: MissingRequiredItem[]) =>
  [...new Set(items.map((item) => item.pinnedBottleName ?? item.ingredientName))].join(", ");

export function GlassPlaceholder() {
  return (
    <div className="flex h-full w-full items-center justify-center text-border-control">
      <svg
        aria-hidden="true"
        data-testid="photo-placeholder"
        viewBox="0 0 64 64"
        className="h-1/2 w-1/2"
        fill="none"
        stroke="currentColor"
        strokeWidth="2.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        <path d="M10 12h44L32 36 10 12ZM32 36v18M20 54h24M17 20h30" />
        <circle cx="40" cy="16" r="5" />
      </svg>
    </div>
  );
}

/** `eager` marks the above-the-fold cards, whose photo is the likely LCP element. */
export function CocktailCard({ card, eager }: { card: Card; eager: boolean }) {
  const hero = card.heroPhoto;
  const labels = [...new Set([card.baseSpirit, ...card.tags.slice(0, 3)].filter((label) => label !== null))];
  const photo = hero && (
    // eslint-disable-next-line @next/next/no-img-element -- gated, pre-sized derivative (ADR-003)
    <img
      src={hero.variants.thumb.url}
      width={hero.variants.thumb.width}
      height={hero.variants.thumb.height}
      alt={hero.altText ?? card.name}
      loading={eager ? "eager" : "lazy"}
      fetchPriority={eager ? "high" : undefined}
      decoding={eager ? undefined : "async"}
      className="h-full w-full object-cover"
    />
  );
  return (
    <article className="h-full min-w-0 overflow-hidden rounded-xl border border-border-subtle bg-surface">
      <CatalogCardLink href={`/cocktails/${card.id}`} className="flex h-full flex-col rounded-xl transition-colors duration-(--duration-press) ease-standard hover:bg-surface-raised focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent active:bg-surface-pressed">
        <div className="aspect-[4/3] w-full overflow-hidden bg-bg">
          {photo ? eager ? photo : <AfterLoad>{photo}</AfterLoad> : <GlassPlaceholder />}
        </div>
        <div className="min-w-0 space-y-2 p-3 break-words">
          <h2 className="text-lg leading-snug font-semibold">{card.name}</h2>
          <p className="text-sm text-accent-2">
            <RatingSummary rating={card.aggregateRating} />
          </p>
          {card.description && <p className="line-clamp-2 text-sm text-ink-muted">{card.description}</p>}
          {labels.length > 0 && (
            <ul aria-label="Tags" className="flex flex-wrap gap-1">
              {labels.map((label) => (
                <li key={label} className={badgeClasses()}>
                  {label}
                </li>
              ))}
            </ul>
          )}
          {card.matchedBottles.length > 0 && (
            <ul aria-label="Matched bottles" className="flex flex-wrap gap-1">
              {card.matchedBottles.map((bottle) => (
                <li key={bottle.id} className={badgeClasses(stockTone(bottle.inStock))}>
                  {bottle.brandName} · {stockLabel(bottle.inStock)}
                  {bottle.isPinned && " · Pinned"}
                </li>
              ))}
            </ul>
          )}
          {!card.isMakeable && (
            <p>
              <Badge tone="warn" className="rounded-lg!">
                <span>
                  <span className="font-semibold">Missing:</span> {missingNames(card.missingRequiredItems)}
                </span>
              </Badge>
            </p>
          )}
        </div>
      </CatalogCardLink>
    </article>
  );
}
