// CMP-002 Cocktail Detail (STR-023). Authenticates before any catalog read (NFR-001).
import { redirect } from "next/navigation";

import { AuthErrorNotice } from "@/components/catalog/AuthErrorNotice";
import { CatalogBackLink } from "@/components/catalog/CatalogBackLink";
import { CatalogHeader } from "@/components/catalog/CatalogHeader";
import { missingNames, RatingSummary } from "@/components/catalog/CocktailCard";
import { CocktailPhotoGallery } from "@/components/catalog/CocktailPhotoGallery";
import { hrefWith, readCatalog, requireCatalogPage, toURLSearchParams, type SearchParams } from "@/components/catalog/page-guard";
import { noticeClass, stockLabel, stockTone, textLink } from "@/components/catalog/styles";
import type { CocktailDetail } from "@/components/catalog/types";
import { CocktailReviewsSection } from "@/components/reviews/CocktailReviewsSection";
import {
  AlertTriangleIcon,
  ArrowLeftIcon,
  Badge,
  badgeClasses,
  buttonClasses,
  PAGE_CONTAINER,
  surfaceCardClass,
  textClass,
} from "@/components/ui";
import { getCocktailDetail } from "@/modules/catalog/read-service";
import { listVisibleReviews } from "@/modules/reviews/projections";

export const dynamic = "force-dynamic";

type RecipeItem = CocktailDetail["recipeItems"][number];

function RecipeLine({ item }: { item: RecipeItem }) {
  const { pinnedBottle, availableBottles } = item;
  const amount = item.quantity === null ? item.unit : `${item.quantity} ${item.unit}`;
  return (
    <li className={`space-y-1 p-3 break-words ${item.isSatisfied ? "" : "bg-warn-tint"}`}>
      <p>
        <span className="text-ink-muted tabular-nums">{amount}</span> <span className="font-medium">{item.ingredient.name}</span>
        {!item.isRequired && <Badge className="ml-2">Optional</Badge>}
      </p>
      {item.preparationNote && <p className="text-sm text-ink-muted">{item.preparationNote}</p>}
      {!item.isSatisfied && (
        <p className="flex items-center gap-1 text-sm font-semibold text-accent-2">
          <AlertTriangleIcon />
          Not available
        </p>
      )}
      {pinnedBottle ? (
        <div className="flex flex-wrap items-center gap-2 text-sm">
          <p className="min-w-0">
            <span className="text-ink-muted">Requires bottle:</span> {pinnedBottle.brandName}
            {pinnedBottle.note && <span className="text-ink-muted"> ({pinnedBottle.note})</span>}
          </p>
          <Badge tone={stockTone(pinnedBottle.inStock)}>{stockLabel(pinnedBottle.inStock)}</Badge>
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
    </li>
  );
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
        {cocktail.isMakeable ? (
          <CatalogBackLink className={`${textLink} -ml-2`}>
            <ArrowLeftIcon />
            Makeable Cocktails
          </CatalogBackLink>
        ) : (
          <section aria-label="Availability" className={`${noticeClass} space-y-2`}>
            <p className="text-base font-semibold">Currently Unavailable</p>
            <p>Missing: {missingNames(cocktail.missingRequiredItems)}</p>
            <CatalogBackLink className={buttonClasses()}>
              Back to Makeable Cocktails
            </CatalogBackLink>
          </section>
        )}
        <div className="grid grid-cols-1 gap-4 md:grid-cols-2 md:items-start">
          <CocktailPhotoGallery name={cocktail.name} photos={photos} />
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
      </main>
    </>
  );
}
