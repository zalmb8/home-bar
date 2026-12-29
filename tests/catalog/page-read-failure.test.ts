// VER-004 SEC-N3: a failed page read reaches the log and the error boundary without SQL or searches.
import { DrizzleQueryError } from "drizzle-orm/errors";
import { isValidElement, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import CocktailsPage from "@/app/(admin)/admin/cocktails/page";
import InventoryPage from "@/app/(admin)/admin/inventory/page";
import CocktailDetailPage from "@/app/(catalog)/cocktails/[cocktailId]/page";
import CatalogPage from "@/app/(catalog)/page";
import { readCatalog } from "@/components/catalog/page-guard";
import { RelatedDrinksSection } from "@/components/catalog/RelatedDrinksSection";
import {
  getCatalogFacetCounts,
  getCocktailDetail,
  getRelatedMakeableCocktails,
  listCocktails,
  listIngredients,
} from "@/modules/catalog/read-service";
import { AppError } from "@/lib/http/errors";
import { listVisibleReviews } from "@/modules/reviews/projections";

vi.mock("next/headers", () => ({ headers: async () => new Headers({ "x-request-id": "req_admin" }) }));
vi.mock("@/components/access/cohost-page", () => ({ requireCoHostPage: async () => true }));
vi.mock("@/modules/access/page-auth", () => ({
  authenticatePage: async () => ({ ok: true, auth: { requestId: "req_1" } }),
}));
vi.mock("@/modules/catalog/read-service", () => ({
  getCatalogFacetCounts: vi.fn(),
  getCocktailDetail: vi.fn(),
  getRelatedMakeableCocktails: vi.fn(),
  listCocktails: vi.fn(),
  listIngredients: vi.fn(),
  parseCocktailListQuery: () => ({}),
  parseIngredientListQuery: () => ({}),
}));
vi.mock("@/modules/reviews/projections", () => ({ listVisibleReviews: vi.fn() }));

const SQL = 'select "id" from "cocktails" where "cocktails"."name" ILIKE $1';
const SEARCH = "%guest-secret-search%";
const LEAKS = /select|ILIKE|guest-secret-search|hunter2|canceling statement/i;

/** What Drizzle throws: the message carries the SQL and bound values, the cause carries the SQLSTATE. */
const databaseError = () =>
  new DrizzleQueryError(
    SQL,
    [SEARCH],
    Object.assign(new Error("canceling statement; postgresql://homebar:hunter2@db/homebar"), { code: "57014" }),
  );

const output: string[] = [];

beforeEach(() => {
  // Drops any queued rejection a test did not consume.
  vi.resetAllMocks();
  output.length = 0;
  for (const method of ["log", "info", "warn", "error", "debug"] as const) {
    vi.spyOn(console, method).mockImplementation((...args) => void output.push(args.map(String).join(" ")));
  }
});
afterEach(() => vi.restoreAllMocks());

const logged = () => output.map((line) => JSON.parse(line) as Record<string, unknown>);

/** The props of every element of `type` in an unrendered tree. */
function propsOf(node: ReactNode, type: unknown): unknown[] {
  if (Array.isArray(node)) return node.flatMap((child) => propsOf(child, type));
  if (!isValidElement<{ children?: ReactNode }>(node)) return [];
  return node.type === type ? [node.props] : propsOf(node.props.children, type);
}

describe("SEC-N3 page read failures", () => {
  it("starts from an error that really carries the SQL and the search", () => {
    const error = databaseError();
    expect(error.message).toContain(SQL);
    expect(error.message).toContain(SEARCH);
  });

  it("readCatalog logs the event and code, and throws a bare error", async () => {
    const thrown = await readCatalog("req_1", () => Promise.reject(databaseError())).catch((error: Error) => error);
    expect(thrown).toBeInstanceOf(Error);
    const error = thrown as Error;
    expect(error.message).toBe("Catalog read failed");
    expect(error.cause).toBeUndefined();
    expect(Object.keys(error)).toEqual([]);
    expect(error.stack).not.toMatch(/guest-secret-search|hunter2|ILIKE/);
    expect(logged()).toEqual([
      { level: "warn", event: "catalog_page_read_failed", requestId: "req_1", error: "Error", code: "57014" },
    ]);
    expect(output.join("\n")).not.toMatch(LEAKS);
  });

  it.each([
    ["catalog", () => CatalogPage({ searchParams: Promise.resolve({ q: "guest-secret-search" }) })],
    [
      "cocktail detail",
      () =>
        CocktailDetailPage({
          params: Promise.resolve({ cocktailId: "01941f2a-0000-7000-8000-000000000001" }),
          searchParams: Promise.resolve({}),
        }),
    ],
  ])("the %s page rejects with a bare error and logs no SQL or search", async (_, render) => {
    vi.mocked(listCocktails).mockRejectedValueOnce(databaseError());
    vi.mocked(getCatalogFacetCounts).mockRejectedValueOnce(databaseError());
    vi.mocked(getCocktailDetail).mockRejectedValueOnce(databaseError());
    await expect(render()).rejects.toThrow(/^Catalog read failed$/);
    expect(logged()).toEqual([
      { level: "warn", event: "catalog_page_read_failed", requestId: "req_1", error: "Error", code: "57014" },
    ]);
    expect(output.join("\n")).not.toMatch(LEAKS);
  });

  it("the guest pages give the review read their request id", async () => {
    vi.mocked(listCocktails).mockRejectedValueOnce(databaseError());
    vi.mocked(getCocktailDetail).mockRejectedValueOnce(databaseError());
    const cocktailId = "01941f2a-0000-7000-8000-000000000001";
    await expect(CatalogPage({ searchParams: Promise.resolve({}) })).rejects.toThrow();
    await expect(
      CocktailDetailPage({ params: Promise.resolve({ cocktailId }), searchParams: Promise.resolve({}) }),
    ).rejects.toThrow();
    expect(listCocktails).toHaveBeenCalledWith(expect.anything(), undefined, "req_1");
    expect(getCocktailDetail).toHaveBeenCalledWith(cocktailId, { includeTotalReviewCount: false, requestId: "req_1" });
  });

  it("the drink page still fails when its review read fails", async () => {
    const id = "01941f2a-0000-7000-8000-000000000001";
    vi.mocked(getCocktailDetail).mockResolvedValueOnce({ id } as Awaited<ReturnType<typeof getCocktailDetail>>);
    vi.mocked(listVisibleReviews).mockRejectedValueOnce(databaseError());
    await expect(
      CocktailDetailPage({ params: Promise.resolve({ cocktailId: id }), searchParams: Promise.resolve({}) }),
    ).rejects.toThrow(/^Catalog read failed$/);
    expect(logged()).toEqual([
      { level: "warn", event: "catalog_page_read_failed", requestId: "req_1", error: "Error", code: "57014" },
    ]);
    expect(output.join("\n")).not.toMatch(LEAKS);
  });

  it.each([
    ["a database error", databaseError(), "57014"],
    ["a 503", new AppError({ status: 503, code: "SERVICE_UNAVAILABLE", message: "canceling statement" }), "SERVICE_UNAVAILABLE"],
  ])("the drink page leaves related drinks out when their read fails with %s", async (_, error, code) => {
    const id = "01941f2a-0000-7000-8000-000000000001";
    vi.mocked(getCocktailDetail).mockResolvedValueOnce({
      id,
      name: "Negroni",
      isMakeable: true,
      photos: [],
      recipeItems: [],
      preparationSteps: [],
      baseSpirit: null,
      flavorProfiles: [],
      tags: [],
      aggregateRating: { averageRating: null, reviewCount: 0 },
    } as unknown as Awaited<ReturnType<typeof getCocktailDetail>>);
    vi.mocked(listVisibleReviews).mockResolvedValueOnce({} as Awaited<ReturnType<typeof listVisibleReviews>>);
    vi.mocked(getRelatedMakeableCocktails).mockRejectedValueOnce(error);

    const element = await CocktailDetailPage({
      params: Promise.resolve({ cocktailId: id }),
      searchParams: Promise.resolve({}),
    });

    expect(propsOf(element, RelatedDrinksSection)).toEqual([{ title: "Related drinks", drinks: [] }]);
    expect(logged()).toEqual([
      expect.objectContaining({ level: "warn", event: "related_drinks_read_failed", requestId: "req_1", code }),
    ]);
    expect(output.join("\n")).not.toMatch(LEAKS);
  });

  it.each([
    ["cocktails", CocktailsPage, listCocktails, "admin_cocktails_read_failed"],
    ["inventory", InventoryPage, listIngredients, "admin_inventory_read_failed"],
  ] as const)("the admin %s page logs its event, request id and code, and renders no data", async (_, page, read, event) => {
    vi.mocked(read).mockRejectedValueOnce(databaseError());
    const element = await page();
    expect(element.props.ready).toBe(false);
    expect(element.props.children).toBeFalsy();
    expect(logged()).toEqual([{ level: "warn", event, requestId: "req_admin", error: "Error", code: "57014" }]);
    expect(output.join("\n")).not.toMatch(LEAKS);
  });
});
