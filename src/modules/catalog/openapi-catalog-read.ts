// Handler-free: route policy, sort allowlists, response schemas and OpenAPI registration of the STR-020
// Catalog Viewer reads (CTR-003). The read service takes its sorts and response types from here.
import { z } from "zod";

import { INGREDIENT_CATEGORIES } from "@/db/schema/catalog";
import { ApiErrorEnvelopeSchema, createPaginatedSchema, openApiRegistry } from "@/lib/openapi/registry";
import type { RoutePolicy } from "@/modules/access/types";

export const CATALOG_READ_POLICY = {
  allowedPrincipals: ["GUEST_PASS", "BAR_GUEST_AUTH_UNLOCKED", "COHOST_BROWSER", "API_TOKEN"],
  requiredApiTokenScope: "read",
  isPromotionRoute: false,
  isCheckIn: false,
  rateLimitBucket: "api_read",
  failureMode: "api_json",
} satisfies RoutePolicy;

export const COCKTAIL_SORTS = [
  "name",
  "-name",
  "rating",
  "-rating",
  "createdAt",
  "-createdAt",
  "updatedAt",
  "-updatedAt",
] as const;
export const INGREDIENT_SORTS = ["name", "-name", "category", "shelf", "-updatedAt"] as const;
export const BOTTLE_SORTS = ["brandName", "-brandName", "-updatedAt"] as const;

const uuid = z.string().openapi({ format: "uuid" });
const dateTime = z.string().openapi({ format: "date-time" });
const nullableString = z.string().nullable();
const category = z.enum(INGREDIENT_CATEGORIES);
const stockMode = z.enum(["direct", "bottle_derived"]);
const total = z.int().min(0);

const flag = z.enum(["true", "false"]);
const facet = z.array(z.string()).optional();
const search = z.string().max(200).optional();
const page = {
  limit: z.int().min(1).max(100).default(50).optional(),
  offset: z.int().min(0).default(0).optional(),
};

const missingItem = z.object({
  recipeItemId: uuid,
  ingredientId: uuid,
  ingredientName: z.string(),
  pinnedBottleId: uuid.nullable(),
  pinnedBottleName: nullableString,
  reason: z.enum(["ingredient_out_of_stock", "pinned_bottle_out_of_stock"]),
});
const aggregateRating = z.object({ averageRating: z.number().min(1).max(5).nullable(), reviewCount: total });
export const variant = z.object({
  url: z.string().openapi({ example: "/api/v1/media/cocktails/{photoId}/thumb" }),
  width: z.int().min(1),
  height: z.int().min(1),
  byteSize: z.int().min(1),
  mimeType: z.literal("image/webp"),
});
export const variants = z.object({ thumb: variant, detail: variant, display: variant });

const cocktailFields = {
  id: uuid,
  name: z.string(),
  description: nullableString,
  baseSpirit: nullableString,
  flavorProfiles: z.array(z.string()),
  tags: z.array(z.string()),
  isMakeable: z.boolean(),
  missingRequiredItems: z.array(missingItem),
  aggregateRating,
  createdAt: dateTime,
  updatedAt: dateTime,
};

export const cocktailCard = openApiRegistry.register(
  "CocktailCard",
  z.object({
    ...cocktailFields,
    photoCount: total,
    heroPhoto: z.object({ id: uuid, altText: nullableString, variants }).nullable(),
    matchedBottles: z.array(
      z.object({
        id: uuid,
        ingredientId: uuid,
        brandName: z.string(),
        inStock: z.boolean(),
        note: nullableString,
        isPinned: z.boolean(),
      }),
    ),
  }),
);

const recipeBottleFields = { id: uuid, brandName: z.string(), inStock: z.boolean(), note: nullableString };
export const recipeBottle = z.object(recipeBottleFields);

export const cocktailDetail = openApiRegistry.register(
  "CocktailDetail",
  z.object({
    ...cocktailFields,
    preparationSteps: z.array(z.string()),
    preparationNotes: nullableString,
    attribution: nullableString,
    recipeItems: z.array(
      z.object({
        id: uuid,
        displayOrder: total,
        quantity: z.number().nullable(),
        unit: z.string(),
        preparationNote: nullableString,
        isRequired: z.boolean(),
        isSatisfied: z.boolean(),
        ingredient: z.object({ id: uuid, name: z.string(), category, stockMode, inStock: z.boolean() }),
        pinnedBottle: recipeBottle.nullable(),
        availableBottles: z.array(recipeBottle),
      }),
    ),
    photos: z.array(
      z.object({
        id: uuid,
        isHero: z.boolean(),
        displayOrder: total,
        altText: nullableString,
        variants,
        createdAt: dateTime,
      }),
    ),
    totalReviewCount: total.optional().openapi({
      description: "Visible plus hidden Reviews. Sent only to Co-Hosts and admin API Tokens.",
    }),
  }),
);

const bottleSummaryFields = {
  ...recipeBottleFields,
  pinnedCocktailCount: total,
  createdAt: dateTime,
  updatedAt: dateTime,
};
export const bottleSummary = openApiRegistry.register("StockedBottleSummary", z.object(bottleSummaryFields));

const ingredientFields = {
  id: uuid,
  name: z.string(),
  category,
  stockMode,
  directInStock: z.boolean(),
  inStock: z.boolean(),
  bottleCount: total,
  inStockBottleCount: total,
  referencingCocktailCount: total,
  createdAt: dateTime,
  updatedAt: dateTime,
};
export const ingredientListItem = openApiRegistry.register(
  "IngredientListItem",
  z.object({
    ...ingredientFields,
    bottles: z.array(bottleSummary).nullable().openapi({ description: "null unless includeBottles=true." }),
  }),
);
const ingredient = openApiRegistry.register(
  "Ingredient",
  z.object({ ...ingredientFields, bottles: z.array(bottleSummary) }),
);

export const bottleListItem = openApiRegistry.register(
  "BottleListItem",
  z.object({ ...bottleSummaryFields, ingredientId: uuid, ingredientName: z.string(), ingredientCategory: category }),
);

const facetCount = openApiRegistry.register("CocktailFacetCount", z.object({ value: z.string(), count: total }));
export const catalogFacets = openApiRegistry.register(
  "CatalogFacetsResponse",
  z.object({
    total: total.openapi({ description: "Cocktails matching every given filter." }),
    makeableTotal: total.openapi({ description: "Matching with makeableOnly=true." }),
    allTotal: total.openapi({ description: "Matching with makeableOnly=false." }),
    baseSpirits: z.array(facetCount),
    flavorProfiles: z.array(facetCount),
    tags: z.array(facetCount),
  }),
);

const ERRORS = {
  400: "BAD_REQUEST: malformed UUID path parameter.",
  401: "Missing, expired or revoked credential.",
  403: "FORBIDDEN_SCOPE: a Promotion Display Session.",
  404: "NOT_FOUND.",
  422: "VALIDATION_ERROR: invalid query parameter, listed in details.fields.",
  429: "RATE_LIMITED: more than the API Token read quota. Includes Retry-After.",
  500: "INTERNAL_ERROR: an unexpected server failure.",
  503: "SERVICE_UNAVAILABLE: a dependency is temporarily unavailable. Retryable.",
  504: "GATEWAY_TIMEOUT. Retryable.",
} as const;

const cocktailFilterParams = {
  makeableOnly: flag.default("true").optional(),
  q: search,
  brand: z.string().max(120).optional(),
  bottleId: uuid.optional(),
  ingredientId: z.array(uuid).optional(),
  baseSpirit: facet,
  flavorProfile: facet,
  tag: facet,
};

const ROUTES = [
  {
    path: "/api/v1/cocktails",
    summary: "List, search and filter Cocktails. Makeable ones only by default.",
    request: {
      query: z.object({
        ...cocktailFilterParams,
        sort: z.enum(COCKTAIL_SORTS).default("name").optional(),
        ...page,
      }),
    },
    response: createPaginatedSchema(cocktailCard),
    errors: [401, 403, 422, 429, 500, 503, 504],
  },
  {
    path: "/api/v1/cocktails/facets",
    summary:
      "Count matching Cocktails and each facet value. A facet group's counts ignore that group's own selection.",
    request: { query: z.object(cocktailFilterParams) },
    response: catalogFacets,
    errors: [401, 403, 422, 429, 500, 503, 504],
  },
  {
    path: "/api/v1/cocktails/{cocktailId}",
    summary: "Fetch one Cocktail with its recipe, photos and rating.",
    request: { params: z.object({ cocktailId: uuid }) },
    response: cocktailDetail,
    errors: [400, 401, 403, 404, 429, 500, 503, 504],
  },
  {
    path: "/api/v1/ingredients",
    summary: "List and search Canonical Ingredients.",
    request: {
      query: z.object({
        q: search,
        category: z.array(category).optional(),
        inStock: flag.optional(),
        includeBottles: flag.default("false").optional(),
        sort: z.enum(INGREDIENT_SORTS).default("name").optional(),
        ...page,
      }),
    },
    response: createPaginatedSchema(ingredientListItem),
    errors: [401, 403, 422, 429, 500, 503, 504],
  },
  {
    path: "/api/v1/ingredients/{ingredientId}",
    summary: "Fetch one Canonical Ingredient with its Stocked Bottles.",
    request: { params: z.object({ ingredientId: uuid }) },
    response: ingredient,
    errors: [400, 401, 403, 404, 429, 500, 503, 504],
  },
  {
    path: "/api/v1/bottles",
    summary: "List and filter Stocked Bottles.",
    request: {
      query: z.object({
        q: search,
        ingredientId: uuid.optional(),
        inStock: flag.optional(),
        sort: z.enum(BOTTLE_SORTS).default("brandName").optional(),
        ...page,
      }),
    },
    response: createPaginatedSchema(bottleListItem),
    errors: [401, 403, 422, 429, 500, 503, 504],
  },
] as const;

export function registerCatalogReadRoutes(): void {
  for (const route of ROUTES) {
    openApiRegistry.registerPath({
      method: "get",
      path: route.path,
      summary: route.summary,
      description: "Guest Pass, Co-Host session, or API Token with read scope or higher.",
      security: [{ GuestPassCookie: [] }, { CoHostCookie: [] }, { BearerAuth: [] }],
      request: route.request,
      responses: {
        200: { description: "OK", content: { "application/json": { schema: route.response } } },
        ...Object.fromEntries(
          route.errors.map((status) => [
            status,
            { description: ERRORS[status], content: { "application/json": { schema: ApiErrorEnvelopeSchema } } },
          ]),
        ),
      },
    });
  }
}
