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

/** The panel for a drink with no photo (#295). Decorative: the name is also in the card heading. */
export function GlassPlaceholder({ name, baseSpirit, compact }: { name: string | null; baseSpirit?: string | null; compact: boolean }) {
  return (
    <div
      aria-hidden="true"
      data-testid="photo-placeholder"
      className={`flex h-full w-full flex-col justify-end gap-1 overflow-hidden bg-linear-to-br from-accent/30 via-surface-raised to-surface ${compact ? "p-2" : "p-2.5 sm:p-3"}`}
    >
      {baseSpirit && <span className="mb-auto truncate text-xs font-medium text-accent-2 capitalize">{baseSpirit}</span>}
      {name !== null && (
        <span
          className={`shrink-0 leading-tight font-bold wrap-anywhere ${compact ? "line-clamp-2 text-sm" : "line-clamp-3 text-base sm:text-lg"}`}
        >
          {name}
        </span>
      )}
    </div>
  );
}

/**
 * A card's picture, filling its parent: the hero thumb, or the tinted panel. A lazy photo waits for
 * the page to load. `compact` fits the panel to the shelf and spotlight; `panelName` is null where
 * the name sits right beside it.
 */
export function CardPhoto({
  card,
  eager,
  compact = false,
  baseSpirit = card.baseSpirit,
  panelName = card.name,
}: {
  card: Card;
  eager: boolean;
  compact?: boolean;
  baseSpirit?: string | null;
  panelName?: string | null;
}) {
  const hero = card.heroPhoto;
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
  if (!photo) return <GlassPlaceholder name={panelName} baseSpirit={baseSpirit} compact={compact} />;
  return eager ? photo : <AfterLoad>{photo}</AfterLoad>;
}

/** `eager` marks the above-the-fold cards, whose photo is the likely LCP element. */
export function CocktailCard({ card, eager }: { card: Card; eager: boolean }) {
  return (
    <article className="h-full min-w-0 overflow-hidden rounded-xl border border-border-subtle bg-surface">
      <CatalogCardLink href={`/cocktails/${card.id}`} className="flex h-full scroll-mt-32 flex-col rounded-xl transition-colors duration-(--duration-press) ease-standard hover:bg-surface-raised focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent active:bg-surface-pressed">
        <div className="aspect-[4/3] w-full overflow-hidden bg-bg">
          <CardPhoto card={card} eager={eager} />
        </div>
        <div className="min-w-0 space-y-1.5 p-2.5 break-words sm:p-3">
          <h2 className="line-clamp-2 text-sm leading-snug font-semibold wrap-anywhere sm:text-base">{card.name}</h2>
          <p className="text-xs text-accent-2 sm:text-sm">
            <RatingSummary rating={card.aggregateRating} />
          </p>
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
                  <span className="font-semibold">Not tonight</span> · Missing: {missingNames(card.missingRequiredItems)}
                </span>
              </Badge>
            </p>
          )}
        </div>
      </CatalogCardLink>
    </article>
  );
}
