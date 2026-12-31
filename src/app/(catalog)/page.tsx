// CMP-002 Catalog Viewer (STR-023). Authenticates before any catalog read (NFR-001).
import Link from "next/link";
import { redirect } from "next/navigation";

import { GateLandingMiss, GateLandingRest } from "@/components/access/GateTransitionProvider";
import { AuthErrorNotice } from "@/components/catalog/AuthErrorNotice";
import { CatalogEmptyState } from "@/components/catalog/CatalogEmptyState";
import { CatalogFilterBar } from "@/components/catalog/CatalogFilterBar";
import { CatalogHeader } from "@/components/catalog/CatalogHeader";
import { CocktailCard } from "@/components/catalog/CocktailCard";
import { FavouritesShelf } from "@/components/catalog/FavouritesShelf";
import { hrefWith, readCatalog, requireCatalogPage, toURLSearchParams, type SearchParams } from "@/components/catalog/page-guard";
import { QuickMoodChips } from "@/components/catalog/QuickMoodChips";
import { UnavailableNoticeBanner } from "@/components/catalog/UnavailableNoticeBanner";
import { buttonClasses, PAGE_CONTAINER, textClass } from "@/components/ui";
import { getCatalogDiscovery, getCatalogFacetCounts, listCocktails, type CocktailSort } from "@/modules/catalog/read-service";

export const dynamic = "force-dynamic";

const PAGE_SIZE = 50;
const SORTS: readonly CocktailSort[] = ["name", "-rating", "-createdAt"];
// Every selected value is repeated in every chip link, so both are bounded to keep the page small.
const MAX_FACET_VALUES = 20;
const MAX_FACET_LENGTH = 64;

/** Trimmed, NUL-free and cut to the contract's length: a mistyped URL is not an error here. */
const text = (value: string | null, max: number) =>
  Array.from((value ?? "").replaceAll("\0", "").trim()).slice(0, max).join("").trim();

const facet = (search: URLSearchParams, key: string) =>
  [
    ...new Set(
      search
        .getAll(key)
        .map((value) => value.replaceAll("\0", "").trim().toLowerCase())
        .filter((value) => value && value.length <= MAX_FACET_LENGTH),
    ),
  ].slice(0, MAX_FACET_VALUES);

export default async function CatalogPage({ searchParams }: { searchParams: SearchParams }) {
  const auth = await requireCatalogPage();
  const params = await searchParams;
  const raw = toURLSearchParams(params);

  const makeableOnly = raw.get("makeableOnly") !== "false";
  const q = text(raw.get("q"), 200);
  const brand = text(raw.get("brand"), 120) || null;
  const sort = SORTS.find((value) => value === raw.get("sort")) ?? "name";
  const rawOffset = raw.get("offset") ?? "";
  const offset = /^\d+$/.test(rawOffset) && Number.isSafeInteger(Number(rawOffset)) ? Number(rawOffset) : 0;
  const selected = {
    baseSpirit: facet(raw, "baseSpirit"),
    flavorProfile: facet(raw, "flavorProfile"),
    tag: facet(raw, "tag"),
  };

  // Featured and favourites belong to the untouched first page only (#351).
  const isDefaultLanding =
    makeableOnly &&
    sort === "name" &&
    offset === 0 &&
    !q &&
    !brand &&
    Object.values(selected).every((values) => values.length === 0);

  // The list and the counts use the same filters; each reads its own snapshot.
  const filters = {
    makeableOnly,
    q: q || null,
    brand,
    bottleId: null,
    ingredientIds: [],
    baseSpirits: selected.baseSpirit,
    flavorProfiles: selected.flavorProfile,
    tags: selected.tag,
  };
  const [{ items, pagination }, facets, discovery] = await readCatalog(auth.requestId, async () => {
    const [list, counts] = await Promise.all([
      listCocktails({ ...filters, sort, limit: PAGE_SIZE, offset }, undefined, auth.requestId),
      getCatalogFacetCounts(filters),
    ]);
    // After the other two, so one page never holds more than two pool connections.
    const featured = isDefaultLanding ? await getCatalogDiscovery(undefined, auth.requestId) : null;
    return [list, counts, featured] as const;
  });

  const search = new URLSearchParams(raw);
  search.delete("authError");
  const returnTo = hrefWith("/", search);
  // Links are built only from the parsed values, never by copying the raw query.
  const filterSearch = new URLSearchParams();
  if (!makeableOnly) filterSearch.set("makeableOnly", "false");
  if (q) filterSearch.set("q", q);
  if (brand) filterSearch.set("brand", brand);
  for (const [key, values] of Object.entries(selected)) {
    for (const value of values) filterSearch.append(key, value);
  }
  if (sort !== "name") filterSearch.set("sort", sort);
  const pageHref = (next: number) => {
    const target = new URLSearchParams(filterSearch);
    if (next > 0) target.set("offset", String(next));
    return hrefWith("/", target);
  };
  // An offset past the end (a shrunken list or a hand-edited URL) goes back to the first page.
  if (items.length === 0 && offset > 0) redirect(pageHref(0));

  const filtered =
    Boolean(q || brand) || Object.values(selected).some((values) => values.length > 0);
  const showAll = new URLSearchParams(filterSearch);
  showAll.set("makeableOnly", "false");

  const mode = discovery?.mode ?? "none";
  // Two eager photos at most on any view, to protect the LCP budget (T28). The grid's 4:3 photos are
  // larger than the shelf's, so they stay eager below it; the spotlight takes one of the two.
  const eagerInGrid = mode === "spotlight" ? 1 : 2;

  return (
    <>
      <CatalogHeader auth={auth} returnTo={returnTo} />
      <main className={`${PAGE_CONTAINER} space-y-3 py-3`}>
        <h1 className="sr-only">Drinks</h1>
        <AuthErrorNotice
          code={params.authError}
          returnTo={returnTo}
          canRetry={auth.principalType === "GUEST_PASS"}
        />
        {params.notice === "cocktail_unavailable" && (
          <UnavailableNoticeBanner dismissHref={pageHref(offset)} />
        )}
        <CatalogFilterBar search={filterSearch.toString()} q={q} facets={facets} />
        {/* Above the featured block, which a tapped chip removes, so the chips stay put. */}
        {makeableOnly && !q && !brand && selected.baseSpirit.length === 0 && (
          <QuickMoodChips facets={facets} selected={selected} sort={sort} />
        )}
        {discovery && discovery.mode !== "none" && <FavouritesShelf discovery={discovery} />}
        {mode === "none" && <GateLandingMiss />}
        <GateLandingRest>
          {items.length === 0 ? (
            <CatalogEmptyState
              filtered={filtered}
              makeableOnly={makeableOnly}
              clearHref={makeableOnly ? "/" : "/?makeableOnly=false"}
              showAllHref={hrefWith("/", showAll)}
            />
          ) : (
            <>
              {mode !== "none" && <h2 className={textClass.heading}>All ready to make</h2>}
              <ul aria-label="Drinks" className="grid grid-cols-2 gap-2.5 sm:gap-3 md:grid-cols-3 lg:grid-cols-4">
                {items.map((card, index) => (
                  <li key={card.id} className="min-w-0">
                    <CocktailCard card={card} eager={index < eagerInGrid} />
                  </li>
                ))}
              </ul>
            </>
          )}
          {(offset > 0 || pagination.hasMore) && (
            <nav aria-label="Pagination" className="flex flex-wrap items-center justify-between gap-2">
              {offset > 0 ? (
                <Link href={pageHref(Math.max(0, offset - PAGE_SIZE))} prefetch={false} className={buttonClasses()}>
                  Previous
                </Link>
              ) : (
                <span />
              )}
              <span className="text-sm text-ink-muted tabular-nums">
                {offset + 1}–{offset + items.length} of {pagination.total}
              </span>
              {pagination.hasMore ? (
                <Link href={pageHref(offset + PAGE_SIZE)} prefetch={false} className={buttonClasses()}>
                  Next
                </Link>
              ) : (
                <span />
              )}
            </nav>
          )}
        </GateLandingRest>
      </main>
    </>
  );
}
