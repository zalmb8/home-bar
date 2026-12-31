// #385: the gate teaser allowlist and its fail-soft read. No database.
import { DrizzleQueryError } from "drizzle-orm/errors";
import { afterEach, describe, expect, it, vi } from "vitest";

import { serviceUnavailable } from "@/lib/http/errors";
import {
  getGateTeaser,
  projectGateTeaser,
  type CatalogDiscovery,
  type CocktailCard,
} from "@/modules/catalog/read-service";

const variant = (name: string, width: number) => ({
  url: `/api/v1/media/cocktails/photo/${name}`,
  width,
  height: width / 2,
  byteSize: 10,
  mimeType: "image/webp" as const,
});

const card = (id: string, hero = true): CocktailCard => ({
  id,
  name: `Drink ${id}`,
  description: "secret description",
  baseSpirit: "gin",
  flavorProfiles: ["bitter"],
  tags: ["classic"],
  isMakeable: true,
  missingRequiredItems: [],
  photoCount: 2,
  heroPhoto: hero
    ? {
        id: `photo-${id}`,
        altText: "A drink",
        variants: { thumb: variant("thumb", 640), detail: variant("detail", 1200), display: variant("display", 2048) },
      }
    : null,
  aggregateRating: { averageRating: 4.5, reviewCount: 2 },
  matchedBottles: [],
  createdAt: "2026-01-01T00:00:00Z",
  updatedAt: "2026-01-01T00:00:00Z",
});

const discovery = (overrides: Partial<CatalogDiscovery> = {}): CatalogDiscovery => ({
  mode: "shelf",
  featuredCocktailId: "a",
  featuredNote: "secret note",
  cards: ["a", "b", "c", "d"].map((id) => card(id)),
  ...overrides,
});

afterEach(() => vi.restoreAllMocks());

describe("projectGateTeaser", () => {
  it("keeps the first three shelf cards in order and marks only the featured one", () => {
    const { mode, cards } = projectGateTeaser(discovery());
    expect(mode).toBe("shelf");
    expect(cards.map(({ id, featured }) => [id, featured])).toEqual([
      ["a", true],
      ["b", false],
      ["c", false],
    ]);
    expect(projectGateTeaser(discovery({ featuredCocktailId: null })).cards.some((c) => c.featured)).toBe(false);
  });

  it("copies exactly the allowlisted fields", () => {
    const teaser = projectGateTeaser(discovery());
    const [first] = teaser.cards;
    expect(Object.keys(first!).sort()).toEqual(
      ["aggregateRating", "baseSpirit", "featured", "heroPhoto", "id", "name"].sort(),
    );
    expect(Object.keys(first!.aggregateRating).sort()).toEqual(["averageRating", "reviewCount"]);
    expect(first!.heroPhoto).toEqual({
      id: "photo-a",
      altText: "A drink",
      width: 640,
      height: 320,
      previewUrl: "/api/v1/media/gate-preview/photo-a",
    });
    expect(JSON.stringify(teaser)).not.toMatch(/secret|bitter|classic|\/media\/cocktails\//);
  });

  it("shows one spotlight card, nothing in none mode, and a null hero photo", () => {
    expect(projectGateTeaser(discovery({ mode: "spotlight" })).cards).toHaveLength(1);
    expect(projectGateTeaser(discovery({ mode: "none" }))).toEqual({ mode: "none", cards: [] });
    expect(projectGateTeaser(discovery({ cards: [] }))).toEqual({ mode: "none", cards: [] });
    expect(projectGateTeaser(discovery({ cards: [card("a", false)] })).cards[0]!.heroPhoto).toBeNull();
  });
});

describe("getGateTeaser", () => {
  // A transaction is used as is, so a fake one stands in for the whole read.
  const failing = async (error: unknown) => {
    const { PgTransaction } = await import("drizzle-orm/pg-core");
    return Object.assign(Object.create(PgTransaction.prototype), {
      select: () => {
        throw error;
      },
    });
  };
  const databaseError = () =>
    new DrizzleQueryError(
      "select secret",
      [],
      Object.assign(new Error("postgresql://homebar:hunter2@db.invalid/homebar"), { code: "57014" }),
    );

  it.each([
    ["a catalog database failure", databaseError()],
    ["a 503", serviceUnavailable()],
  ])("fails soft on %s and logs no message", async (_name, error) => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await expect(getGateTeaser(await failing(error), "req_1")).resolves.toEqual({ mode: "none", cards: [] });
    const logged = warn.mock.calls.flat().join("\n");
    expect(logged).toContain("gate_teaser_unavailable");
    expect(logged).not.toMatch(/hunter2|select secret/);
  });

  it("rethrows a defect", async () => {
    await expect(getGateTeaser(await failing(new TypeError("bug")))).rejects.toThrow("bug");
  });
});
