// The whole household catalog, so that any Cocktail can be pinned or excluded (DOM-006 Invariant 4).
import { request, type Result } from "@/components/catalog/admin/api";
import type { CocktailCard } from "@/modules/catalog/read-service";

interface Page {
  items: CocktailCard[];
  pagination: { hasMore: boolean };
}

/** All pages or a failure: a partial list must never pass for the whole catalog. */
export async function loadCatalog(): Promise<Result<CocktailCard[]>> {
  const byId = new Map<string, CocktailCard>();
  for (let offset = 0; ; ) {
    const result = await request<Page>(`/api/v1/cocktails?makeableOnly=false&sort=name&limit=100&offset=${offset}`);
    if (!result.ok) return result;
    for (const item of result.data.items) byId.set(item.id, item);
    offset += result.data.items.length;
    if (!result.data.pagination.hasMore || result.data.items.length === 0) break;
  }
  return { ok: true, data: [...byId.values()] };
}
