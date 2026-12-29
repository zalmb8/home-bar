import { describe, expect, it } from "vitest";

import { groupByShelf, rowSubtitle, stockMessage, withBottles } from "../../src/components/catalog/admin/stock-helpers";
import { INGREDIENT_CATEGORIES } from "../../src/db/schema/catalog";
import type { IngredientResource, StockedBottleSummary } from "../../src/modules/catalog/read-service";

const ingredient = (name: string, category = "spirit", inStock = true): IngredientResource =>
  ({
    id: name,
    name,
    category,
    stockMode: "direct",
    directInStock: inStock,
    inStock,
    bottleCount: 0,
    inStockBottleCount: 0,
    bottles: [],
  }) as unknown as IngredientResource;

const bottle = (brandName: string, inStock: boolean) =>
  ({ id: brandName, brandName, inStock }) as unknown as StockedBottleSummary;

describe("groupByShelf", () => {
  it("orders shelves as a bar does, alphabetically within each, and drops empty ones", () => {
    const shelves = groupByShelf([
      ingredient("Tonic", "mixer"),
      ingredient("Rum"),
      ingredient("Campari", "liqueur"),
      ingredient("Gin"),
    ]);
    expect(shelves.map((shelf) => [shelf.label, shelf.rows.map((row) => row.name)])).toEqual([
      ["Spirits", ["Gin", "Rum"]],
      ["Liqueurs", ["Campari"]],
      ["Mixers", ["Tonic"]],
    ]);
  });

  it("has a shelf for every category", () => {
    const items = INGREDIENT_CATEGORIES.map((category) => ingredient(category, category));
    expect(groupByShelf(items)).toHaveLength(INGREDIENT_CATEGORIES.length);
  });
});

describe("rowSubtitle", () => {
  it("says Out for a direct ingredient, and names the bottles that are there", () => {
    const gin = ingredient("Gin");
    expect(rowSubtitle(gin)).toBe("");
    expect(rowSubtitle(ingredient("Gin", "spirit", false))).toBe("Out");
    expect(rowSubtitle(withBottles(gin, [bottle("Alpha", true)]))).toBe("Alpha");
    expect(rowSubtitle(withBottles(gin, [bottle("Alpha", false)]))).toBe("Out · Alpha");
    expect(rowSubtitle(withBottles(gin, [bottle("Alpha", true), bottle("Beta", false)]))).toBe("Alpha");
    expect(rowSubtitle(withBottles(gin, [bottle("Alpha", false), bottle("Beta", false)]))).toBe("Out");
  });
});

describe("stockMessage", () => {
  it("counts the drinks a switch moved", () => {
    expect(stockMessage("Gin", false, 2)).toBe("Gin is out. 2 drinks off the menu.");
    expect(stockMessage("Gin", true, 1)).toBe("Gin is in stock. 1 drink ready.");
    expect(stockMessage("Gin", false, 0)).toBe("Gin is out. No drinks affected.");
  });
});
