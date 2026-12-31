// Pure rules of the Stock list, apart from the components so unit tests can import them.
import { countPhrase } from "@/components/access/format";
import type { IngredientResource, StockedBottleSummary } from "@/modules/catalog/read-service";

/** Bar-shelf order, as the API's `sort=shelf` pages it; `sort=category` is alphabetical. */
export const SHELVES = [
  ["spirit", "Spirits"],
  ["liqueur", "Liqueurs"],
  ["fortified_wine", "Fortified wine"],
  ["mixer", "Mixers"],
  ["juice", "Juices"],
  ["syrup", "Syrups"],
  ["bitters", "Bitters"],
  ["garnish", "Garnish"],
  ["other", "Other"],
] as const;

export const categoryLabel = (category: string) => category.replaceAll("_", " ");

/** The non-empty shelves of one page, each alphabetical. */
export function groupByShelf(items: readonly IngredientResource[]) {
  return SHELVES.flatMap(([category, label]) => {
    const rows = items
      .filter((item) => item.category === category)
      .sort((a, b) => a.name.localeCompare(b.name, "en") || a.id.localeCompare(b.id));
    return rows.length > 0 ? [{ category, label, rows }] : [];
  });
}

/** The second line of a row; empty for a direct ingredient that is in stock. */
export function rowSubtitle(ingredient: IngredientResource): string {
  const bottles = ingredient.bottles ?? [];
  if (bottles.length === 0) return ingredient.inStock ? "" : "Out";
  if (bottles.length === 1) return ingredient.inStock ? bottles[0]!.brandName : `Out · ${bottles[0]!.brandName}`;
  return (
    bottles
      .filter((bottle) => bottle.inStock)
      .map((bottle) => bottle.brandName)
      .join(", ") || "Out"
  );
}

export function stockMessage(name: string, inStock: boolean, affected: number): string {
  const drinks = countPhrase([affected, "drink"]);
  const state = `${name} is ${inStock ? "in stock" : "out"}.`;
  if (!drinks) return `${state} No drinks affected.`;
  return `${state} ${drinks} ${inStock ? "ready" : "off the menu"}.`;
}

export const readyPhrase = (count: number) => `${count} ${count === 1 ? "drink" : "drinks"} ready`;

/**
 * The parent's stock is derived from its bottles here rather than taken from the response, so sibling
 * changes that answer out of order cannot overwrite each other.
 */
export function withBottles(ingredient: IngredientResource, bottles: StockedBottleSummary[]): IngredientResource {
  const inStockBottleCount = bottles.filter((bottle) => bottle.inStock).length;
  return {
    ...ingredient,
    bottles,
    bottleCount: bottles.length,
    inStockBottleCount,
    stockMode: bottles.length > 0 ? "bottle_derived" : "direct",
    // Gaining a first bottle or losing the last one clears the direct flag (DOM-004).
    directInStock: false,
    inStock: inStockBottleCount > 0,
  };
}

export const changeBottle = (id: string, patch: Partial<StockedBottleSummary>) => (ingredient: IngredientResource) =>
  withBottles(
    ingredient,
    (ingredient.bottles ?? []).map((bottle) => (bottle.id === id ? { ...bottle, ...patch } : bottle)),
  );
