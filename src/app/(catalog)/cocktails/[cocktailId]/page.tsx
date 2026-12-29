// CMP-002 Cocktail Detail (STR-023). Authenticates before any catalog read (NFR-001).
import { redirect } from "next/navigation";

import { AuthErrorNotice } from "@/components/catalog/AuthErrorNotice";
import { CatalogBackLink } from "@/components/catalog/CatalogBackLink";
import { CatalogHeader } from "@/components/catalog/CatalogHeader";
import { formatRating, missingNames } from "@/components/catalog/CocktailCard";
import { CocktailPhotoGallery } from "@/components/catalog/CocktailPhotoGallery";
import { hrefWith, readCatalog, requireCatalogPage, toURLSearchParams, type SearchParams } from "@/components/catalog/page-guard";
import { noticeClass, secondaryLink, stockLabel, stockPill, tagPill, textLink } from "@/components/catalog/styles";
import type { CocktailDetail } from "@/components/catalog/types";
import { CocktailReviewsSection } from "@/components/reviews/CocktailReviewsSection";
import { PAGE_CONTAINER } from "@/components/ui/frame";
import { getCocktailDetail } from "@/modules/catalog/read-service";
import { listVisibleReviews } from "@/modules/reviews/projections";

export const dynamic = "force-dynamic";

type RecipeItem = CocktailDetail["recipeItems"][number];

function RecipeLine({ item }: { item: RecipeItem }) {
  const { pinnedBottle, availableBottles } = item;
  const amount = item.quantity === null ? item.unit : `${item.quantity} ${item.unit}`;
  return (
    <li
      className={`space-y-1 rounded-lg border p-3 break-words ${
        item.isSatisfied ? "border-neutral-800" : "border-amber-600 bg-amber-950/30"
      }`}
    >
      <p>
        <span className="text-neutral-400">{amount}</span> <span className="font-medium">{item.ingredient.name}</span>
        {!item.isRequired && <span className={`${tagPill} ml-2`}>Optional</span>}
      </p>
      {item.preparationNote && <p className="text-sm text-neutral-400">{item.preparationNote}</p>}
      {!item.isSatisfied && <p className="text-sm font-semibold text-amber-300">⚠ Not available</p>}
      {pinnedBottle ? (
        <div className="flex flex-wrap items-center gap-2 text-sm">
          <p className="min-w-0">
            <span className="text-neutral-400">Requires bottle:</span> {pinnedBottle.brandName}
            {pinnedBottle.note && <span className="text-neutral-400"> ({pinnedBottle.note})</span>}
          </p>
          <span className={stockPill(pinnedBottle.inStock)}>{stockLabel(pinnedBottle.inStock)}</span>
        </div>
      ) : (
        availableBottles.length > 0 && (
          <div className="text-sm">
            <p className="text-neutral-400">On hand:</p>
            <ul className="list-disc pl-5">
              {availableBottles.map((bottle) => (
                <li key={bottle.id}>
                  {bottle.brandName}
                  {bottle.note && <span className="text-neutral-400"> ({bottle.note})</span>}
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
            ← Makeable Cocktails
          </CatalogBackLink>
        ) : (
          <section aria-label="Availability" className={`${noticeClass} space-y-2`}>
            <p className="text-base font-semibold">Currently Unavailable</p>
            <p>Missing: {missingNames(cocktail.missingRequiredItems)}</p>
            <CatalogBackLink className={secondaryLink}>
              Back to Makeable Cocktails
            </CatalogBackLink>
          </section>
        )}
        <div className="grid grid-cols-1 gap-4 md:grid-cols-2 md:items-start">
          <CocktailPhotoGallery name={cocktail.name} photos={photos} />
          <div className="min-w-0 space-y-2">
            <h1 className="text-2xl font-semibold">{cocktail.name}</h1>
            <p className="text-amber-300">{formatRating(cocktail.aggregateRating)}</p>
            {cocktail.description && <p className="text-neutral-300">{cocktail.description}</p>}
            {labels.length > 0 && (
              <ul aria-label="Tags" className="flex flex-wrap gap-1">
                {labels.map((label) => (
                  <li key={label} className={tagPill}>
                    {label}
                  </li>
                ))}
              </ul>
            )}
            {cocktail.attribution && <p className="text-sm text-neutral-400">From: {cocktail.attribution}</p>}
          </div>
        </div>
        <div className="grid grid-cols-1 gap-4 md:grid-cols-2 md:items-start">
          <section className="min-w-0 space-y-2">
            <h2 className="text-lg font-semibold">Ingredients</h2>
            <ul className="space-y-2">
              {cocktail.recipeItems.map((item) => (
                <RecipeLine key={item.id} item={item} />
              ))}
            </ul>
          </section>
          <section className="min-w-0 space-y-2">
            <h2 className="text-lg font-semibold">Preparation</h2>
            <ol className="list-decimal space-y-2 pl-6">
              {cocktail.preparationSteps.map((step, index) => (
                <li key={index}>{step}</li>
              ))}
            </ol>
            {cocktail.preparationNotes && <p className="text-sm text-neutral-400">{cocktail.preparationNotes}</p>}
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
