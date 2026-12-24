// VER-004 SEC-N3: a failed page read reaches the log and the error boundary without SQL or searches.
import { DrizzleQueryError } from "drizzle-orm/errors";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import CocktailsPage from "@/app/(admin)/admin/cocktails/page";
import InventoryPage from "@/app/(admin)/admin/inventory/page";
import { readCatalog } from "@/components/catalog/page-guard";
import { listCocktails, listIngredients } from "@/modules/catalog/read-service";

vi.mock("@/components/access/cohost-page", () => ({ requireCoHostPage: async () => true }));
vi.mock("@/modules/catalog/read-service", () => ({
  listCocktails: vi.fn(),
  listIngredients: vi.fn(),
  parseCocktailListQuery: () => ({}),
  parseIngredientListQuery: () => ({}),
}));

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
  output.length = 0;
  for (const method of ["log", "info", "warn", "error", "debug"] as const) {
    vi.spyOn(console, method).mockImplementation((...args) => void output.push(args.map(String).join(" ")));
  }
});
afterEach(() => vi.restoreAllMocks());

const logged = () => output.map((line) => JSON.parse(line) as Record<string, unknown>);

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
    ["cocktails", CocktailsPage, listCocktails, "admin_cocktails_read_failed"],
    ["inventory", InventoryPage, listIngredients, "admin_inventory_read_failed"],
  ] as const)("the admin %s page logs only its event and renders no data", async (_, page, read, event) => {
    vi.mocked(read).mockRejectedValueOnce(databaseError());
    const element = await page();
    expect(element.props.ready).toBe(false);
    expect(element.props.children).toBeFalsy();
    expect(logged()).toEqual([{ level: "error", event }]);
    expect(output.join("\n")).not.toMatch(LEAKS);
  });
});
