// CMP-002 Cocktail Detail (STR-023). Authenticates before any catalog read (NFR-001).
import { redirect } from "next/navigation";

import { AuthErrorNotice } from "@/components/catalog/AuthErrorNotice";
import { CatalogBackLink } from "@/components/catalog/CatalogBackLink";
import { CatalogHeader } from "@/components/catalog/CatalogHeader";
import { missingNames, RatingSummary } from "@/components/catalog/CocktailCard";
import { CocktailPhotoGallery } from "@/components/catalog/CocktailPhotoGallery";
import { hrefWith, readCatalog, requireCatalogPage, toURLSearchParams, type SearchParams } from "@/components/catalog/page-guard";
import { RelatedDrinksSection } from "@/components/catalog/RelatedDrinksSection";
import { stockLabel, stockTone, textLink } from "@/components/catalog/styles";
import type { CocktailDetail } from "@/components/catalog/types";
import { CocktailReviewsSection } from "@/components/reviews/CocktailReviewsSection";
import {
  AlertTriangleIcon,
  ArrowLeftIcon,
  Badge,
  badgeClasses,
  PAGE_CONTAINER,
  surfaceCardClass,
  textClass,
} from "@/components/ui";
import { logDbWarning } from "@/modules/access/rate-limit";
import { getCocktailDetail, getRelatedMakeableCocktails } from "@/modules/catalog/read-service";
import { listVisibleReviews } from "@/modules/reviews/projections";

export const dynamic = "force-dynamic";

type RecipeItem = CocktailDetail["recipeItems"][number];

function RecipeLine({ item }: { item: RecipeItem }) {
  const { pinnedBottle, availableBottles } = item;
  const amount = item.quantity === null ? item.unit : `${item.quantity} ${item.unit}`;
  return (
    <li
      className={`grid grid-cols-[5.5rem_minmax(0,1fr)] items-baseline gap-x-3 px-3 py-2.5 break-words ${
        item.isSatisfied ? "" : "bg-warn-tint"
      }`}
    >
      <p className="font-semibold text-ink tabular-nums wrap-anywhere">{amount}</p>
      <div className="min-w-0 space-y-1">
        <p>
          <span className="font-medium text-ink">{item.ingredient.name}</span>
          {!item.isRequired && <Badge className="ml-2">Optional</Badge>}
        </p>
        {item.preparationNote && <p className="text-sm text-ink-muted">{item.preparationNote}</p>}
        {!item.isSatisfied && (
          <p className="flex items-center gap-1 text-sm font-semibold text-accent-2">
            <AlertTriangleIcon />
            Out of stock
          </p>
        )}
        {pinnedBottle ? (
          <div className="flex flex-wrap items-center gap-2 text-sm">
            <p className="min-w-0">
              <span className="text-ink-muted">Requires bottle:</span> {pinnedBottle.brandName}
              {pinnedBottle.note && <span className="text-ink-muted"> ({pinnedBottle.note})</span>}
            </p>
            {/* An unsatisfied row already says "Out of stock" above. */}
            {item.isSatisfied && <Badge tone={stockTone(pinnedBottle.inStock)}>{stockLabel(pinnedBottle.inStock)}</Badge>}
          </div>
        ) : (
          availableBottles.length > 0 && (
            <div className="text-sm">
              <p className="text-ink-muted">On hand:</p>
              <ul className="list-disc pl-5">
                {availableBottles.map((bottle) => (
                  <li key={bottle.id}>
                    {bottle.brandName}
                    {bottle.note && <span className="text-ink-muted"> ({bottle.note})</span>}
                  </li>
                ))}
              </ul>
            </div>
          )
        )}
      </div>
    </li>
  );
}

/** Related drinks are an extra: a failed read leaves them out rather than failing the drink page. */
async function readRelatedDrinks(cocktailId: string, fallbackToAnyMakeable: boolean, requestId: string) {
  try {
    return await getRelatedMakeableCocktails(cocktailId, { limit: 4, fallbackToAnyMakeable, requestId });
  } catch (error) {
    logDbWarning("related_drinks_read_failed", error, requestId);
    return [];
  }
}

export default async function CocktailDetailPage({
  params,
  searchParams,
}: {
  params: Promise<{ cocktailId: string }>;
  searchParams: SearchParams;
}) {
  const auth = await requireCatalogPage();
  const { cocktailId } = await params;
  // A malformed id is null too, so a stale QR code never dead-ends.
  const cocktail = await readCatalog(auth.requestId, () =>
    getCocktailDetail(cocktailId, { includeTotalReviewCount: false, requestId: auth.requestId }),
  );
  if (!cocktail) redirect("/?notice=cocktail_unavailable");
  const reviewsPage = await readCatalog(auth.requestId, () =>
    listVisibleReviews(cocktail.id, {
      limit: 50,
      offset: 0,
      sort: "-updatedAt",
      viewerUserId: auth.userProfileId ?? null,
    }),
  );

  const relatedDrinks = await readRelatedDrinks(cocktail.id, !cocktail.isMakeable, auth.requestId);

  const query = await searchParams;
  const search = toURLSearchParams(query);
  search.delete("authError");
  const returnTo = hrefWith(`/cocktails/${cocktail.id}`, search);
  const photos = [...cocktail.photos].sort((a, b) => Number(b.isHero) - Number(a.isHero));
  const labels = [...new Set([cocktail.baseSpirit, ...cocktail.flavorProfiles, ...cocktail.tags])].filter(
    (label) => label !== null,
  );

  return (
    <>
      <CatalogHeader auth={auth} returnTo={returnTo} />
      <main className={`${PAGE_CONTAINER} space-y-3 py-3 break-words`}>
        <AuthErrorNotice code={query.authError} returnTo={returnTo} canRetry={auth.principalType === "GUEST_PASS"} />
        <CatalogBackLink className={`${textLink} -ml-2`}>
          <ArrowLeftIcon />
          Drinks
        </CatalogBackLink>
        <div className={`grid grid-cols-1 gap-4 ${photos.length > 0 ? "md:grid-cols-2 md:items-start" : ""}`}>
          {photos.length > 0 && <CocktailPhotoGallery key={cocktail.id} name={cocktail.name} photos={photos} />}
          <div className="min-w-0 space-y-2">
            <h1 className={textClass.title}>{cocktail.name}</h1>
            <p className="text-accent-2">
              <RatingSummary rating={cocktail.aggregateRating} />
            </p>
            {cocktail.description && <p>{cocktail.description}</p>}
            {labels.length > 0 && (
              <ul aria-label="Tags" className="flex flex-wrap gap-1">
                {labels.map((label) => (
                  <li key={label} className={badgeClasses()}>
                    {label}
                  </li>
                ))}
              </ul>
            )}
            {cocktail.attribution && <p className="text-sm text-ink-muted">From: {cocktail.attribution}</p>}
          </div>
        </div>
        {!cocktail.isMakeable && (
          <>
            <p role="status" className="flex items-start gap-2 rounded-lg border border-warn-border bg-warn-tint px-3 py-2 text-sm">
              <AlertTriangleIcon className="mt-0.5 shrink-0" />
              <span className="min-w-0">
                <span className="font-semibold">Not tonight:</span> we&apos;re out of{" "}
                {missingNames(cocktail.missingRequiredItems)}.
              </span>
            </p>
            <RelatedDrinksSection title="Other drinks to try" drinks={relatedDrinks} />
          </>
        )}
        <div className="grid grid-cols-1 gap-4 md:grid-cols-2 md:items-start">
          <section className="min-w-0 space-y-2">
            <h2 className={textClass.heading}>Ingredients</h2>
            <ul className={`${surfaceCardClass} divide-y divide-border-subtle overflow-hidden p-0!`}>
              {cocktail.recipeItems.map((item) => (
                <RecipeLine key={item.id} item={item} />
              ))}
            </ul>
          </section>
          <section className="min-w-0 space-y-2">
            <h2 className={textClass.heading}>Preparation</h2>
            <ol className="list-decimal space-y-2 pl-6">
              {cocktail.preparationSteps.map((step, index) => (
                <li key={index}>{step}</li>
              ))}
            </ol>
            {cocktail.preparationNotes && <p className="text-sm text-ink-muted">{cocktail.preparationNotes}</p>}
          </section>
        </div>
        <CocktailReviewsSection
          key={cocktail.id}
          initialReviewsPage={reviewsPage}
          viewerMode={auth.principalType === "GUEST_PASS" ? "guest_pass" : "authenticated"}
          viewerUserId={auth.userProfileId}
        />
        {cocktail.isMakeable && <RelatedDrinksSection title="Related drinks" drinks={relatedDrinks} />}
      </main>
    </>
  );
}
