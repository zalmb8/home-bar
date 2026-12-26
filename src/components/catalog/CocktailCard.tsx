import { AfterLoad } from "./AfterLoad";
import { CatalogCardLink } from "./CatalogCardLink";
import type { CocktailCard as Card, MissingRequiredItem } from "./types";
import { stockLabel, stockPill, tagPill } from "./styles";

export const formatRating = ({ averageRating, reviewCount }: Card["aggregateRating"]) =>
  reviewCount > 0 && averageRating !== null
    ? `${averageRating.toFixed(1)} ★ (${reviewCount})`
    : "Be the first to rate!";

export const missingNames = (items: MissingRequiredItem[]) =>
  [...new Set(items.map((item) => item.pinnedBottleName ?? item.ingredientName))].join(", ");

export function GlassPlaceholder() {
  return (
    <div className="flex h-full w-full items-center justify-center text-neutral-600">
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
    <article className="h-full min-w-0 overflow-hidden rounded-xl border border-neutral-800 bg-neutral-900/60">
      <CatalogCardLink href={`/cocktails/${card.id}`} className="flex h-full flex-col">
        <div className="aspect-[4/3] w-full overflow-hidden bg-neutral-900">
          {photo ? eager ? photo : <AfterLoad>{photo}</AfterLoad> : <GlassPlaceholder />}
        </div>
        <div className="min-w-0 space-y-2 p-3 break-words">
          <h2 className="text-lg leading-snug font-semibold">{card.name}</h2>
          <p className="text-sm text-amber-300">{formatRating(card.aggregateRating)}</p>
          {card.description && <p className="line-clamp-2 text-sm text-neutral-400">{card.description}</p>}
          {labels.length > 0 && (
            <ul aria-label="Tags" className="flex flex-wrap gap-1">
              {labels.map((label) => (
                <li key={label} className={tagPill}>
                  {label}
                </li>
              ))}
            </ul>
          )}
          {card.matchedBottles.length > 0 && (
            <ul aria-label="Matched bottles" className="flex flex-wrap gap-1">
              {card.matchedBottles.map((bottle) => (
                <li key={bottle.id} className={stockPill(bottle.inStock)}>
                  {bottle.brandName} · {stockLabel(bottle.inStock)}
                  {bottle.isPinned && " · Pinned"}
                </li>
              ))}
            </ul>
          )}
          {!card.isMakeable && (
            <p className="rounded-lg border border-amber-700 px-2 py-1 text-sm text-amber-200">
              <span className="font-semibold">Missing:</span> {missingNames(card.missingRequiredItems)}
            </p>
          )}
        </div>
      </CatalogCardLink>
    </article>
  );
}
