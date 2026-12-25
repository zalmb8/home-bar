// VER-004 T5-T9 (STR-019): the pure evaluators. The SQL builders are covered by the integration suite.
import { describe, expect, it } from "vitest";

import {
  computeCocktailMakeableState,
  computeEffectiveInStock,
  computeItemSatisfied,
  computeMatchedBottles,
  escapeLikePattern,
  isUuid,
  matchesBottle,
} from "@/modules/catalog/makeable";

const bottle = (id: string, ingredientId: string, brandName: string, inStock: boolean) => ({
  id,
  ingredientId,
  brandName,
  inStock,
  note: null,
});

const goose = bottle("b-goose", "vodka", "Grey Goose", true);
const titos = bottle("b-titos", "vodka", "Tito's", false);
const london = bottle("b-london", "gin", "Beefeater London Dry", true);
const beef24 = bottle("b-24", "gin", "Beefeater 24", false);
const empress = bottle("b-empress", "gin", "Empress 1908", true);
// In the order the read service selects them: inStock DESC, brandName ASC.
const shelf = [london, empress, goose, beef24, titos];

const item = (ingredientId: string, pinnedBottleId: string | null = null) => ({ ingredientId, pinnedBottleId });

const RECIPES = {
  "Vodka Martini": [item("vodka")],
  "Goose Gimlet": [item("vodka", goose.id)],
  "Tito's Mule": [item("vodka", titos.id)],
  Negroni: [item("gin")],
  "Split Gin Fizz": [item("gin", empress.id), item("gin")],
  "Empress Only": [item("gin", empress.id)],
};
type Name = keyof typeof RECIPES;
const UNMAKEABLE = new Set<Name>(["Tito's Mule"]);

type Query = { brand?: string | null; bottleId?: string; q?: string | null };

/** Stands in for PostgreSQL's ILIKE, which the integration suite covers. */
function matchedBottles(
  items: ReturnType<typeof item>[],
  bottles: typeof shelf,
  query: Query & { makeableOnly: boolean },
) {
  const has = (name: string, term: string) => name.toLowerCase().includes(term.toLowerCase());
  const candidates = bottles.map((entry) => ({
    ...entry,
    brandMatches: query.brand ? has(entry.brandName, query.brand) : true,
    textMatches: query.q ? has(entry.brandName, query.q) : false,
  }));
  return computeMatchedBottles(items, candidates, query);
}

/** The list view as a caller composes it, for bottle-only queries. */
function search(query: Query, makeableOnly: boolean): Record<string, string[]> {
  const result: Record<string, string[]> = {};
  for (const name of Object.keys(RECIPES) as Name[]) {
    if (makeableOnly && UNMAKEABLE.has(name)) continue;
    const matched = matchedBottles(RECIPES[name], shelf, { ...query, makeableOnly });
    if (matched.length > 0) result[name] = matched.map((entry) => entry.brandName);
  }
  return result;
}

describe("T5: live stock and Makeable derivation", () => {
  it("uses directInStock only without bottles", () => {
    expect(computeEffectiveInStock(true, [])).toEqual({
      stockMode: "direct",
      effectiveInStock: true,
      bottleCount: 0,
      inStockBottleCount: 0,
    });
    expect(computeEffectiveInStock(false, []).effectiveInStock).toBe(false);
    expect(computeEffectiveInStock(false, [goose, titos])).toEqual({
      stockMode: "bottle_derived",
      effectiveInStock: true,
      bottleCount: 2,
      inStockBottleCount: 1,
    });
    expect(computeEffectiveInStock(true, [titos]).effectiveInStock).toBe(false);
  });

  it("satisfies optional items always and pinned items only from their bottle", () => {
    const optional = { isRequired: false, pinnedBottleId: titos.id };
    expect(computeItemSatisfied(optional, false, false)).toBe(true);
    const pinned = { isRequired: true, pinnedBottleId: titos.id };
    expect(computeItemSatisfied(pinned, true, false)).toBe(false);
    expect(computeItemSatisfied(pinned, true, null)).toBe(false);
    expect(computeItemSatisfied(pinned, false, true)).toBe(true);
    const generic = { isRequired: true, pinnedBottleId: null };
    expect(computeItemSatisfied(generic, true, null)).toBe(true);
    expect(computeItemSatisfied(generic, false, null)).toBe(false);
  });

  it("lists missing required items with reasons, in display order then id", () => {
    const base = { ingredientName: "Vodka", pinnedBottleName: null, pinnedBottleId: null, isRequired: true };
    const state = computeCocktailMakeableState([
      { ...base, id: "c", ingredientId: "vodka", displayOrder: 1, isSatisfied: false },
      {
        ...base,
        id: "b",
        ingredientId: "vodka",
        pinnedBottleId: titos.id,
        pinnedBottleName: "Tito's",
        displayOrder: 1,
        isSatisfied: false,
      },
      { ...base, id: "a", ingredientId: "peel", displayOrder: 2, isRequired: false, isSatisfied: true },
      { ...base, id: "d", ingredientId: "syrup", displayOrder: 0, isSatisfied: true },
    ]);
    expect(state.isMakeable).toBe(false);
    expect(state.missingRequiredItems.map((entry) => [entry.recipeItemId, entry.reason])).toEqual([
      ["b", "pinned_bottle_out_of_stock"],
      ["c", "ingredient_out_of_stock"],
    ]);
    expect(state.missingRequiredItems[0]).toEqual({
      recipeItemId: "b",
      ingredientId: "vodka",
      ingredientName: "Vodka",
      pinnedBottleId: titos.id,
      pinnedBottleName: "Tito's",
      reason: "pinned_bottle_out_of_stock",
    });
  });

  it("is never Makeable with no recipe items", () => {
    expect(computeCocktailMakeableState([])).toEqual({ isMakeable: false, missingRequiredItems: [] });
  });
});

describe("T6: REV-002 [D3] truth table", () => {
  it("brand=Grey Goose in both views", () => {
    for (const makeableOnly of [true, false]) {
      expect(search({ brand: "grey goose" }, makeableOnly)).toEqual({
        "Vodka Martini": ["Grey Goose"],
        "Goose Gimlet": ["Grey Goose"],
      });
    }
  });

  it("brand=Tito's matches nothing when Makeable only", () => {
    expect(search({ brand: "Tito's" }, true)).toEqual({});
  });

  it("brand=Tito's in the show-all view", () => {
    expect(search({ brand: "Tito's" }, false)).toEqual({
      "Vodka Martini": ["Tito's"],
      "Tito's Mule": ["Tito's"],
    });
  });
});

describe("T7: multi-bottle substring and per-item exclusion", () => {
  it("keeps cocktails matched through the in-stock bottle", () => {
    expect(search({ brand: "Beefeater" }, true)).toEqual({
      Negroni: ["Beefeater London Dry"],
      "Split Gin Fizz": ["Beefeater London Dry"],
    });
  });

  it("lists every matching bottle, in stock first, in the show-all view", () => {
    expect(search({ brand: "Beefeater" }, false)).toEqual({
      Negroni: ["Beefeater London Dry", "Beefeater 24"],
      "Split Gin Fizz": ["Beefeater London Dry", "Beefeater 24"],
    });
  });

  it("excludes a bottle when every item for its ingredient pins another", () => {
    expect(matchesBottle(RECIPES["Empress Only"], london)).toBe(false);
    expect(matchesBottle(RECIPES["Empress Only"], empress)).toBe(true);
    expect(matchesBottle(RECIPES["Split Gin Fizz"], london)).toBe(true);
    expect(matchesBottle([item("gin", empress.id), item("gin", london.id)], beef24)).toBe(false);
  });

  it("flags only the pinned bottle as isPinned", () => {
    const matched = matchedBottles(RECIPES["Split Gin Fizz"], shelf, { q: "e", makeableOnly: true });
    expect(matched.map((entry) => [entry.brandName, entry.isPinned])).toEqual([
      ["Beefeater London Dry", false],
      ["Empress 1908", true],
    ]);
  });

  it("keeps the order the bottles arrived in, listing each once", () => {
    const tied = [bottle("b", "gin", "Mike", true), bottle("a", "gin", "Mike", true), bottle("z", "gin", "Alpha", false)];
    const matched = matchedBottles([item("gin")], [...tied, ...tied], { brand: "i", makeableOnly: false });
    expect(matched.map((entry) => entry.id)).toEqual(["b", "a"]);
  });
});

describe("T8: q with brand, wildcards and blanks", () => {
  it("follows the T6 rules for q alone", () => {
    expect(search({ q: "tito's" }, true)).toEqual({});
    expect(search({ q: "tito's" }, false)).toEqual({ "Vodka Martini": ["Tito's"], "Tito's Mule": ["Tito's"] });
  });

  it("unions q bottle matches into the brand set", () => {
    const query = { q: "Tito's", brand: "Grey Goose", makeableOnly: false };
    const matched = matchedBottles(RECIPES["Vodka Martini"], shelf, query);
    expect(matched.map((entry) => entry.brandName)).toEqual(["Grey Goose", "Tito's"]);
    const makeable = matchedBottles(RECIPES["Vodka Martini"], shelf, { ...query, makeableOnly: true });
    expect(makeable.map((entry) => entry.brandName)).toEqual(["Grey Goose"]);
  });

  it("returns nothing when no bottle query applies", () => {
    for (const query of [{}, { q: "stirred" }, { brand: "", q: null }]) {
      expect(matchedBottles(RECIPES.Negroni, shelf, { ...query, makeableOnly: false })).toEqual([]);
    }
  });

  it("escapes LIKE wildcards and the escape character", () => {
    expect(escapeLikePattern("100%")).toBe("100\\%");
    expect(escapeLikePattern("a_b\\c")).toBe("a\\_b\\\\c");
    expect(escapeLikePattern("Tito's")).toBe("Tito's");
    expect(search({ brand: "%" }, false)).toEqual({});
    expect(search({ brand: "_" }, false)).toEqual({});
  });
});

describe("T9: bottleId", () => {
  const pinned = (name: Name, bottleId: string, makeableOnly: boolean) =>
    matchedBottles(RECIPES[name], shelf, { bottleId, makeableOnly }).map((entry) => entry.isPinned);

  it("applies the same per-item and stock rules as brand", () => {
    for (const makeableOnly of [true, false]) {
      expect(Object.keys(search({ bottleId: goose.id }, makeableOnly))).toEqual(["Vodka Martini", "Goose Gimlet"]);
      expect(pinned("Goose Gimlet", goose.id, makeableOnly)).toEqual([true]);
      expect(pinned("Vodka Martini", goose.id, makeableOnly)).toEqual([false]);
    }
    expect(search({ bottleId: titos.id }, true)).toEqual({});
    expect(Object.keys(search({ bottleId: titos.id }, false))).toEqual(["Vodka Martini", "Tito's Mule"]);
  });

  it("intersects with brand", () => {
    expect(search({ bottleId: goose.id, brand: "Tito" }, false)).toEqual({});
  });

  it("recognises only well-formed uuids", () => {
    expect(isUuid("01941f2a-7b3c-7d10-8e2f-1a2b3c4d5e6f")).toBe(true);
    expect(isUuid("01941f2a7b3c7d108e2f1a2b3c4d5e6f")).toBe(false);
    expect(isUuid("")).toBe(false);
  });
});
