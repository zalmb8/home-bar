// The Cocktail of the Week spotlight and the House favourites shelf above the guest catalog (#351).
import { GateLandingSlot } from "@/components/access/GateTransitionProvider";
import { badgeClasses, textClass } from "@/components/ui";

import { CatalogCardLink } from "./CatalogCardLink";
import { CardPhoto, RatingSummary } from "./CocktailCard";
import { ScrollFadeStrip } from "./ScrollFadeStrip";
import type { CatalogDiscovery, CocktailCard as Card } from "./types";

const linkClasses =
  "h-full scroll-mt-32 rounded-xl transition-colors duration-(--duration-press) ease-standard hover:bg-surface-raised focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent active:bg-surface-pressed";

/** The note is Co-Host text, so it is only ever rendered as a text node. */
function Spotlight({ card, note }: { card: Card; note: string | null }) {
  const blurb = note ?? card.description;
  return (
    <article className="overflow-hidden rounded-xl border border-accent/65 bg-surface">
      <CatalogCardLink href={`/cocktails/${card.id}`} className={`flex min-h-[112px] ${linkClasses}`}>
        <div className="relative w-28 shrink-0 bg-bg sm:w-40">
          <div className="absolute inset-0">
            <CardPhoto card={card} eager compact panelName={null} />
          </div>
        </div>
        <div className="min-w-0 flex-1 space-y-1 p-3 wrap-anywhere">
          <p className={badgeClasses("warn")}>Cocktail of the week</p>
          <h2 className={`line-clamp-2 leading-snug ${textClass.heading}`}>{card.name}</h2>
          {blurb && <p className={`${note ? "line-clamp-5" : "line-clamp-2"} ${textClass.small}`}>{blurb}</p>}
          <p className="text-xs text-accent-2 sm:text-sm">
            <RatingSummary rating={card.aggregateRating} />
          </p>
        </div>
      </CatalogCardLink>
    </article>
  );
}

function ShelfCard({ card, featured }: { card: Card; featured: boolean }) {
  return (
    <article
      className={`h-full overflow-hidden rounded-xl border bg-surface ${featured ? "border-accent/65" : "border-border-subtle"}`}
    >
      {/* The photo panel paints over the link's inset outline, so the ring is drawn again above it. */}
      <CatalogCardLink
        href={`/cocktails/${card.id}`}
        className={`relative flex flex-col focus-visible:after:pointer-events-none focus-visible:after:absolute focus-visible:after:inset-0 focus-visible:after:rounded-xl focus-visible:after:border-2 focus-visible:after:border-accent ${linkClasses}`}
      >
        <div className="relative aspect-[16/10] w-full overflow-hidden bg-bg">
          {/* The pill takes the panel's top line, so the featured panel leaves the spirit out. */}
          <CardPhoto card={card} eager={false} compact baseSpirit={featured ? null : card.baseSpirit} />
          {featured && (
            <span className="absolute top-1.5 left-1.5 rounded-full border border-accent/65 bg-bg/90 px-2 py-0.5 text-xs font-medium text-accent-2">
              Drink of the week
            </span>
          )}
        </div>
        <div className="min-w-0 space-y-1 p-2 wrap-anywhere">
          <h3 className="line-clamp-2 text-sm leading-snug font-semibold">{card.name}</h3>
          <p className="text-xs text-accent-2">
            <RatingSummary rating={card.aggregateRating} />
          </p>
        </div>
      </CatalogCardLink>
    </article>
  );
}

export function FavouritesShelf({ discovery }: { discovery: CatalogDiscovery }) {
  const { mode, cards, featuredCocktailId, featuredNote } = discovery;
  if (mode === "spotlight") {
    return (
      <GateLandingSlot cardId={cards[0]!.id} className="relative">
        <Spotlight card={cards[0]!} note={featuredNote} />
      </GateLandingSlot>
    );
  }
  return (
    <section aria-labelledby="favourites-heading" className="space-y-2">
      <h2 id="favourites-heading" className={textClass.heading}>
        {featuredCocktailId === null ? "House favourites" : "Featured & favourites"}
      </h2>
      {/* Bleeds to the screen edges, so a cut-off card shows there is more to scroll. */}
      <ScrollFadeStrip as="ul" data-testid="favourites-shelf" className="-mx-4 flex snap-x snap-proximity scroll-px-4 gap-2.5 overflow-x-auto px-4">
        {/* `relative` keeps each card's screen-reader text inside the rail, or it widens the page. */}
        {cards.map((card) => (
          <GateLandingSlot key={card.id} cardId={card.id} as="li" className="relative w-[148px] shrink-0 snap-start">
            <ShelfCard card={card} featured={card.id === featuredCocktailId} />
          </GateLandingSlot>
        ))}
      </ScrollFadeStrip>
    </section>
  );
}
