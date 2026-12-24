// The whole household catalog, so that any Cocktail can be pinned or excluded (DOM-006 Invariant 4).
import { request, type Failure, type Result } from "@/components/catalog/admin/api";
import type { CocktailCard } from "@/modules/catalog/read-service";

interface Page {
  items: CocktailCard[];
  pagination: { total: number; hasMore: boolean };
}

const changed: Failure = {
  ok: false,
  status: 409,
  code: "CATALOG_CHANGED",
  message: "The cocktail list changed while it was loading.",
  details: {},
  retryAfterSeconds: null,
};

/** All pages or a failure: a partial list must never pass for the whole catalog. */
export async function loadCatalog(): Promise<Result<CocktailCard[]>> {
  const byId = new Map<string, CocktailCard>();
  let total: number | undefined;
  for (let offset = 0; ; ) {
    const result = await request<Page>(`/api/v1/cocktails?makeableOnly=false&sort=name&limit=100&offset=${offset}`);
    if (!result.ok) return result;
    // A delete or rename between pages can shift a Cocktail past the offset.
    total ??= result.data.pagination.total;
    if (result.data.pagination.total !== total) return changed;
    for (const item of result.data.items) byId.set(item.id, item);
    offset += result.data.items.length;
    if (!result.data.pagination.hasMore || result.data.items.length === 0) break;
  }
  return byId.size === total ? { ok: true, data: [...byId.values()] } : changed;
}
