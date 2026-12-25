// Live Makeable computation and REV-002 [D3] brand-name search (DOM-004 invariants 5-6, CTR-003).
// The pure evaluators and the SQL builders express the same rules; keep them in step.
import { Column, is, sql, type AnyColumn, type SQL } from "drizzle-orm";

export type StockMode = "direct" | "bottle_derived";

export interface MissingRequiredItem {
  recipeItemId: string;
  ingredientId: string;
  ingredientName: string;
  pinnedBottleId: string | null;
  pinnedBottleName: string | null;
  reason: "ingredient_out_of_stock" | "pinned_bottle_out_of_stock";
}

export interface MatchedBottleItem {
  id: string;
  ingredientId: string;
  brandName: string;
  inStock: boolean;
  note: string | null;
  isPinned: boolean;
}

// PostgreSQL rejects a malformed uuid with an error; to a lookup it is just an unknown id.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isUuid(value: string): boolean {
  return UUID.test(value);
}

export function computeEffectiveInStock(
  directInStock: boolean,
  bottles: ReadonlyArray<{ inStock: boolean }>,
): { stockMode: StockMode; effectiveInStock: boolean; bottleCount: number; inStockBottleCount: number } {
  const bottleCount = bottles.length;
  const inStockBottleCount = bottles.filter((bottle) => bottle.inStock).length;
  return {
    stockMode: bottleCount === 0 ? "direct" : "bottle_derived",
    effectiveInStock: bottleCount === 0 ? directInStock : inStockBottleCount > 0,
    bottleCount,
    inStockBottleCount,
  };
}

export function computeItemSatisfied(
  item: { isRequired: boolean; pinnedBottleId: string | null },
  ingredientEffectiveInStock: boolean,
  pinnedBottleInStock: boolean | null,
): boolean {
  if (!item.isRequired) return true;
  if (item.pinnedBottleId !== null) return pinnedBottleInStock === true;
  return ingredientEffectiveInStock === true;
}

export function computeCocktailMakeableState(
  items: ReadonlyArray<{
    id: string;
    ingredientId: string;
    ingredientName: string;
    pinnedBottleId: string | null;
    pinnedBottleName: string | null;
    isRequired: boolean;
    displayOrder: number;
    isSatisfied: boolean;
  }>,
): { isMakeable: boolean; missingRequiredItems: MissingRequiredItem[] } {
  const missingRequiredItems = items
    .filter((item) => item.isRequired && !item.isSatisfied)
    .sort((a, b) => a.displayOrder - b.displayOrder || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .map(
      (item): MissingRequiredItem => ({
        recipeItemId: item.id,
        ingredientId: item.ingredientId,
        ingredientName: item.ingredientName,
        pinnedBottleId: item.pinnedBottleId,
        pinnedBottleName: item.pinnedBottleName,
        reason: item.pinnedBottleId !== null ? "pinned_bottle_out_of_stock" : "ingredient_out_of_stock",
      }),
    );
  return {
    isMakeable: items.length >= 1 && items.every((item) => item.isSatisfied),
    missingRequiredItems,
  };
}

/** True when some recipe item pins this bottle, or takes any bottle of its ingredient. */
export function matchesBottle(
  recipeItems: ReadonlyArray<{ ingredientId: string; pinnedBottleId: string | null }>,
  bottle: { id: string; ingredientId: string },
): boolean {
  return recipeItems.some(
    (item) =>
      item.pinnedBottleId === bottle.id ||
      (item.ingredientId === bottle.ingredientId && item.pinnedBottleId === null),
  );
}

/**
 * A bottle with PostgreSQL's verdict on the search terms. Matching is not repeated in JavaScript,
 * which folds case differently (`İ`), so a brand SQL matched is always reported.
 */
export interface BottleCandidate extends Omit<MatchedBottleItem, "isPinned"> {
  /** Matches `brand`; true when there is no brand term. */
  brandMatches: boolean;
  /** Matches `q`; false when there is no `q`. */
  textMatches: boolean;
}

/** Keeps the order of `bottles`, which the caller reads as `inStock DESC, brandName ASC, id ASC`. */
export function computeMatchedBottles(
  recipeItems: ReadonlyArray<{ ingredientId: string; pinnedBottleId: string | null }>,
  bottles: ReadonlyArray<BottleCandidate>,
  query: { brand?: string | null; bottleId?: string | null; makeableOnly: boolean },
): MatchedBottleItem[] {
  const bottleId = query.bottleId?.toLowerCase() || null;
  const hasBottleFilter = Boolean(query.brand) || bottleId !== null;

  const matched = new Map<string, MatchedBottleItem>();
  for (const bottle of bottles) {
    // brand and bottleId intersect; q brand-name hits are added on top of that set.
    const byFilter =
      hasBottleFilter && (bottleId === null || bottle.id.toLowerCase() === bottleId) && bottle.brandMatches;
    if (!byFilter && !bottle.textMatches) continue;
    if (query.makeableOnly && !bottle.inStock) continue;
    if (!matchesBottle(recipeItems, bottle)) continue;
    matched.set(bottle.id, {
      id: bottle.id,
      ingredientId: bottle.ingredientId,
      brandName: bottle.brandName,
      inStock: bottle.inStock,
      note: bottle.note,
      isPinned: recipeItems.some((item) => item.pinnedBottleId === bottle.id),
    });
  }
  return [...matched.values()];
}

/**
 * The order of names and brands: ICU English, whatever the database's default collation is (musl
 * gives byte order). Every `ORDER BY` of a name goes through here, with `id` as the last key.
 */
export function byName(expression: AnyColumn | SQL): SQL {
  return sql`${expression} COLLATE "en-x-icu"`;
}

/** Makes `\`, `%` and `_` literal in a `LIKE ... ESCAPE '\'` pattern. */
export function escapeLikePattern(raw: string): string {
  return raw.replace(/[\\%_]/g, "\\$&");
}

// Drizzle drops the table name from columns selected in a join-free query, which would rebind an
// outer "id" to the subquery's own table. Qualifying inside a nested fragment prevents that.
function outer(expression: AnyColumn | SQL): SQL {
  return is(expression, Column)
    ? sql`${expression.table}.${sql.identifier(expression.name)}`
    : sql`${expression}`;
}

/** The one case-insensitive substring match, used both to filter and to report what matched. */
export function contains(expression: SQL, term: string): SQL {
  return sql`${expression} ILIKE ${`%${escapeLikePattern(term)}%`} ESCAPE '\\'`;
}

export function ingredientEffectiveInStockSql(
  ingredientIdExpr: AnyColumn | SQL,
  directInStockExpr: AnyColumn | SQL,
): SQL<boolean> {
  const ingredientId = outer(ingredientIdExpr);
  return sql<boolean>`(CASE
    WHEN EXISTS (SELECT 1 FROM stocked_bottles sb WHERE sb.ingredient_id = ${ingredientId})
    THEN EXISTS (SELECT 1 FROM stocked_bottles sb WHERE sb.ingredient_id = ${ingredientId} AND sb.in_stock = true)
    ELSE ${outer(directInStockExpr)}
  END)`;
}

export function cocktailIsMakeableSql(cocktailIdExpr: AnyColumn | SQL): SQL<boolean> {
  const cocktailId = outer(cocktailIdExpr);
  const ingredientInStock = ingredientEffectiveInStockSql(sql`ci.id`, sql`ci.direct_in_stock`);
  return sql<boolean>`(
    EXISTS (SELECT 1 FROM recipe_items ri0 WHERE ri0.cocktail_id = ${cocktailId})
    AND NOT EXISTS (
      SELECT 1
      FROM recipe_items ri
      INNER JOIN canonical_ingredients ci ON ci.id = ri.ingredient_id
      LEFT JOIN stocked_bottles pb ON pb.id = ri.pinned_bottle_id
      WHERE ri.cocktail_id = ${cocktailId}
        AND ri.is_required = true
        AND NOT (
          CASE
            WHEN ri.pinned_bottle_id IS NOT NULL THEN COALESCE(pb.in_stock, false)
            ELSE ${ingredientInStock}
          END
        )
    )
  )`;
}

/**
 * Cocktails with at least one bottle that satisfies brand AND bottleId and matches a recipe item.
 * This covers bottle stock only: a Makeable view must also apply `cocktailIsMakeableSql`.
 * With neither brand nor bottleId there is no filter.
 */
export function cocktailMatchesBottleFilterSql(
  cocktailIdExpr: AnyColumn | SQL,
  filter: { brand?: string | null; bottleId?: string | null; makeableOnly: boolean },
): SQL<boolean> {
  const { brand, bottleId, makeableOnly } = filter;
  if (!brand && !bottleId) return sql<boolean>`true`;
  if (bottleId && !isUuid(bottleId)) return sql<boolean>`false`;

  const conditions: SQL[] = [];
  if (bottleId) conditions.push(sql`b.id = ${bottleId}`);
  if (brand) conditions.push(contains(sql`b.brand_name`, brand));
  if (makeableOnly) conditions.push(sql`b.in_stock = true`);
  conditions.push(sql`EXISTS (
    SELECT 1 FROM recipe_items r
    WHERE r.cocktail_id = ${outer(cocktailIdExpr)}
      AND (r.pinned_bottle_id = b.id OR (r.ingredient_id = b.ingredient_id AND r.pinned_bottle_id IS NULL))
  )`);
  return sql<boolean>`EXISTS (SELECT 1 FROM stocked_bottles b WHERE ${sql.join(conditions, sql` AND `)})`;
}

/** Free-text `q` over cocktail text, facets, ingredient names and (by the stock rule) brand names. */
export function cocktailMatchesFreeTextSql(
  cocktail: Record<
    "id" | "name" | "description" | "attribution" | "baseSpirit" | "flavorProfiles" | "tags",
    AnyColumn
  >,
  q: string | null,
  makeableOnly: boolean,
): SQL<boolean> {
  if (!q) return sql<boolean>`true`;
  return sql<boolean>`(
    ${contains(outer(cocktail.name), q)}
    OR ${contains(outer(cocktail.description), q)}
    OR ${contains(outer(cocktail.attribution), q)}
    OR ${contains(outer(cocktail.baseSpirit), q)}
    OR EXISTS (SELECT 1 FROM unnest(${outer(cocktail.flavorProfiles)}) fp WHERE ${contains(sql`fp`, q)})
    OR EXISTS (SELECT 1 FROM unnest(${outer(cocktail.tags)}) t WHERE ${contains(sql`t`, q)})
    OR EXISTS (
      SELECT 1 FROM recipe_items r
      INNER JOIN canonical_ingredients ci ON ci.id = r.ingredient_id
      WHERE r.cocktail_id = ${outer(cocktail.id)} AND ${contains(sql`ci.name`, q)}
    )
    OR ${cocktailMatchesBottleFilterSql(cocktail.id, { brand: q, makeableOnly })}
  )`;
}
