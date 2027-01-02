// Handler-free: route policies, request schemas and OpenAPI registration of the STR-021 mutations (CTR-004).
import { z } from "zod";

import { INGREDIENT_CATEGORIES, UNMEASURED_UNITS } from "@/db/schema/catalog";
import { ApiErrorEnvelopeSchema, openApiRegistry } from "@/lib/openapi/registry";
import type { RoutePolicy } from "@/modules/access/types";

export const CATALOG_WRITE_POLICY = {
  allowedPrincipals: ["COHOST_BROWSER", "API_TOKEN"],
  requiredApiTokenScope: "write",
  isCoHostOnly: true,
  isPromotionRoute: false,
  isCheckIn: false,
  rateLimitBucket: "api_mutation",
  failureMode: "api_json",
} satisfies RoutePolicy;

export const COCKTAIL_DELETE_POLICY = {
  ...CATALOG_WRITE_POLICY,
  requiredApiTokenScope: "admin",
} satisfies RoutePolicy;

export const MAX_RECIPE_ITEMS = 50;
const MAX_DISPLAY_ORDER = 2_147_483_647;
const MIN_QUANTITY = 0.001;
const MAX_QUANTITY = 9999.999;

// ---------------------------------------------------------------------------
// Request schemas. Text is trimmed of all Unicode whitespace before it is measured. An empty
// optional string is accepted here and stored as null by the write service.
// ---------------------------------------------------------------------------

/** Lengths count code points, as PostgreSQL's char_length does. PostgreSQL text cannot hold NUL, and
 * an unpaired surrogate would be stored as U+FFFD. */
const text = (min: number, max: number, base = z.string().trim()) =>
  base
    .refine((value) => !value.includes("\0"), "must not contain a NUL character")
    .refine((value) => !/\p{Surrogate}/u.test(value), "must not contain an unpaired surrogate")
    .refine((value) => [...value].length >= min, `must be at least ${min} character(s)`)
    .refine((value) => [...value].length <= max, `must be at most ${max} characters`)
    .openapi({ minLength: min, maxLength: max });
const lowered = (min: number, max: number) => text(min, max, z.string().trim().toLowerCase());
const optionalText = (max: number) => text(0, max).nullable().optional();
const tokenList = (maxItems: number) =>
  z
    .array(lowered(1, 40))
    .overwrite((values) => [...new Set(values)])
    .max(maxItems);
const uuid = z.uuidv7();

/** `recipe_items.quantity` is `numeric(8,3)`, which would round a finer amount without saying so. */
const quantity = z
  .number()
  .min(MIN_QUANTITY)
  .max(MAX_QUANTITY)
  // Not `value * 1000`: 1.005 * 1000 is 1004.9999999999999.
  .refine((value) => Number(value.toFixed(3)) === value, "must have at most 3 decimal places")
  .openapi({ description: "At most 3 decimal places. A finer amount is refused, not rounded." });

const recipeItem = z
  .strictObject({
    ingredientId: uuid,
    pinnedBottleId: uuid.nullable().default(null),
    quantity: quantity.nullable().default(null),
    unit: text(1, 32),
    preparationNote: optionalText(150),
    isRequired: z.boolean().default(true),
    displayOrder: z.int().min(0).max(MAX_DISPLAY_ORDER),
  })
  .superRefine((item, context) => {
    const unit = item.unit.toLowerCase();
    if (item.quantity === null && !(UNMEASURED_UNITS as readonly string[]).includes(unit)) {
      context.addIssue({
        code: "custom",
        path: ["quantity"],
        message: `quantity may be null only when unit is one of: ${UNMEASURED_UNITS.join(", ")}`,
      });
    }
  });

const cocktailFields = {
  name: text(1, 120),
  description: optionalText(500),
  preparationSteps: z.array(text(1, 500)).min(1).max(30),
  preparationNotes: optionalText(1000),
  attribution: optionalText(200),
  baseSpirit: lowered(0, 50).nullable().optional(),
  flavorProfiles: tokenList(10).optional(),
  tags: tokenList(15).optional(),
  recipeItems: z.array(recipeItem).min(1).max(MAX_RECIPE_ITEMS),
};

const atLeastOne = (body: object) => Object.values(body).some((value) => value !== undefined);
const EMPTY_PATCH = "at least one field is required";

export const cocktailBody = z.strictObject(cocktailFields);
export const cocktailPatchBody = z.strictObject(cocktailFields).partial().refine(atLeastOne, EMPTY_PATCH);

const ingredientName = text(1, 100);
const category = z.enum(INGREDIENT_CATEGORIES);
export const ingredientBody = z.strictObject({ name: ingredientName, category, inStock: z.boolean().default(false) });
export const ingredientPatchBody = z
  .strictObject({ name: ingredientName.optional(), category: category.optional(), inStock: z.boolean().optional() })
  .refine(atLeastOne, EMPTY_PATCH);
export const stockBody = z.strictObject({ inStock: z.boolean() });

const brandName = text(1, 120);
const note = optionalText(200);
export const bottleBody = z.strictObject({ brandName, inStock: z.boolean().default(true), note });
/** `ingredientId` is immutable, so supplying it fails like any other unknown key. */
export const bottlePatchBody = z
  .strictObject({ brandName: brandName.optional(), note, inStock: z.boolean().optional() })
  .refine(atLeastOne, EMPTY_PATCH);

export type CocktailInput = z.output<typeof cocktailBody>;
export type CocktailPatchInput = z.output<typeof cocktailPatchBody>;
export type RecipeItemInput = z.output<typeof recipeItem>;
export type IngredientInput = z.output<typeof ingredientBody>;
export type IngredientPatchInput = z.output<typeof ingredientPatchBody>;
export type BottleInput = z.output<typeof bottleBody>;
export type BottlePatchInput = z.output<typeof bottlePatchBody>;

// ---------------------------------------------------------------------------
// OpenAPI
// ---------------------------------------------------------------------------

const id = z.string().openapi({ format: "uuid" });
const dateTime = z.string().openapi({ format: "date-time" });
const count = z.int().min(0);
const stockMode = z.enum(["direct", "bottle_derived"]);

const AFFECTED_COUNT_DESCRIPTION =
  "How many Cocktails this change made or unmade Makeable. Informational only: it is computed under a lock on " +
  "the changed Ingredient alone, so simultaneous stock changes to two Ingredients of one Cocktail can " +
  "misreport it slightly. Stored stock and Makeable state stay exact.";

// Registered by the CTR-003 read module, which the manifest runs first.
const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const withAffectedCount = (name: string) => ({
  allOf: [
    ref(name),
    {
      type: "object" as const,
      properties: {
        affectedMakeableCocktailCount: {
          type: "integer" as const,
          minimum: 0,
          description: AFFECTED_COUNT_DESCRIPTION,
        },
      },
      required: ["affectedMakeableCocktailCount"],
    },
  ],
});

const ingredientSummary = z.object({
  id,
  name: z.string(),
  stockMode,
  inStock: z.boolean(),
  bottleCount: count,
  inStockBottleCount: count,
});
const bottleMutation = z.object({
  bottle: z.object({
    id,
    ingredientId: id,
    brandName: z.string(),
    inStock: z.boolean(),
    note: z.string().nullable(),
    pinnedCocktailCount: count,
    createdAt: dateTime,
    updatedAt: dateTime,
  }),
  ingredient: ingredientSummary,
  affectedMakeableCocktailCount: count.openapi({ description: AFFECTED_COUNT_DESCRIPTION }),
});

const ERRORS = {
  400: "BAD_REQUEST: malformed JSON or path UUID, invalid Idempotency-Key, or CSRF origin mismatch.",
  401: "Missing, expired or revoked credential.",
  403: "FORBIDDEN_COHOST_REQUIRED, FORBIDDEN_SCOPE or API_TOKEN_INSUFFICIENT_SCOPE.",
  404: "NOT_FOUND.",
  409: "DUPLICATE_RESOURCE, REFERENCE_CONFLICT, CONFIRMATION_REQUIRED or IDEMPOTENCY_KEY_CONFLICT.",
  413: "PAYLOAD_TOO_LARGE.",
  415: "UNSUPPORTED_MEDIA_TYPE: the body is not JSON.",
  422: "VALIDATION_ERROR, with the offending fields in details.fields.",
  429: "RATE_LIMITED: more than the API Token mutation quota. Includes Retry-After.",
  500: "INTERNAL_ERROR: an unexpected server failure.",
  503: "SERVICE_UNAVAILABLE: a dependency is temporarily unavailable. Retryable.",
  504: "GATEWAY_TIMEOUT. Retryable.",
} as const;

type Status = keyof typeof ERRORS;

const COMMON: Status[] = [400, 401, 403, 422, 429, 500, 503, 504];
const WITH_BODY: Status[] = [...COMMON, 413, 415];

interface WriteRoute {
  method: "post" | "put" | "patch" | "delete";
  path: string;
  summary: string;
  body?: z.ZodType;
  status?: 201;
  response: z.ZodType | ReturnType<typeof ref> | ReturnType<typeof withAffectedCount>;
  errors: Status[];
  query?: z.ZodObject;
}

const params = (path: string) => {
  const name = /\{(\w+)\}/.exec(path)?.[1];
  return name ? z.object({ [name]: id }) : undefined;
};

const ROUTES: WriteRoute[] = [
  {
    method: "post",
    path: "/api/v1/cocktails",
    summary: "Create a Cocktail and its Recipe Items.",
    body: cocktailBody,
    status: 201,
    response: ref("CocktailDetail"),
    errors: [...WITH_BODY, 409],
  },
  {
    method: "put",
    path: "/api/v1/cocktails/{cocktailId}",
    summary: "Replace a Cocktail and its Recipe Items.",
    body: cocktailBody,
    response: ref("CocktailDetail"),
    errors: [...WITH_BODY, 404, 409],
  },
  {
    method: "patch",
    path: "/api/v1/cocktails/{cocktailId}",
    summary: "Partially update a Cocktail. recipeItems, when sent, replaces the whole list.",
    body: cocktailPatchBody,
    response: ref("CocktailDetail"),
    errors: [...WITH_BODY, 404, 409],
  },
  {
    method: "delete",
    path: "/api/v1/cocktails/{cocktailId}",
    summary: "Permanently delete a Cocktail with its photos, Reviews and overrides.",
    query: z.object({
      confirmDeleteReviews: z.enum(["true", "false"]).default("false").optional(),
      expectedReviewCount: count.optional(),
    }),
    response: z.object({ id, deleted: z.literal(true), deletedReviewCount: count, deletedPhotoCount: count }),
    errors: [...COMMON, 404, 409],
  },
  {
    method: "post",
    path: "/api/v1/ingredients",
    summary: "Create a Canonical Ingredient.",
    body: ingredientBody,
    status: 201,
    response: ref("Ingredient"),
    errors: [...WITH_BODY, 409],
  },
  {
    method: "patch",
    path: "/api/v1/ingredients/{ingredientId}",
    summary: "Rename or recategorize an Ingredient, or set its direct stock while it has no bottles.",
    body: ingredientPatchBody,
    response: withAffectedCount("Ingredient"),
    errors: [...WITH_BODY, 404, 409],
  },
  {
    method: "put",
    path: "/api/v1/ingredients/{ingredientId}/stock",
    summary: "Set the direct stock of an Ingredient with no bottles.",
    body: stockBody,
    response: withAffectedCount("Ingredient"),
    errors: [...WITH_BODY, 404],
  },
  {
    method: "delete",
    path: "/api/v1/ingredients/{ingredientId}",
    summary: "Delete an unreferenced Ingredient with no bottles.",
    response: z.object({ deletedIngredientId: id, deleted: z.literal(true) }),
    errors: [...COMMON, 404, 409],
  },
  {
    method: "post",
    path: "/api/v1/ingredients/{ingredientId}/bottles",
    summary: "Add a Stocked Bottle to an Ingredient.",
    body: bottleBody,
    status: 201,
    response: bottleMutation,
    errors: [...WITH_BODY, 404, 409],
  },
  {
    method: "patch",
    path: "/api/v1/bottles/{bottleId}",
    summary: "Update a Stocked Bottle. Its ingredient cannot change.",
    body: bottlePatchBody,
    response: bottleMutation,
    errors: [...WITH_BODY, 404, 409],
  },
  {
    method: "put",
    path: "/api/v1/bottles/{bottleId}/stock",
    summary: "Set a Stocked Bottle's stock.",
    body: stockBody,
    response: bottleMutation,
    errors: [...WITH_BODY, 404],
  },
  {
    method: "delete",
    path: "/api/v1/bottles/{bottleId}",
    summary: "Delete an unpinned Stocked Bottle.",
    response: z.object({ deletedBottleId: id, ingredient: ingredientSummary, revertedToDirectOutOfStock: z.boolean() }),
    errors: [...COMMON, 404, 409],
  },
];

const json = <T>(schema: T) => ({ "application/json": { schema } });

export function registerCatalogWriteRoutes(): void {
  for (const route of ROUTES) {
    const scope = route.method === "delete" && route.path === "/api/v1/cocktails/{cocktailId}" ? "admin" : "write";
    openApiRegistry.registerPath({
      method: route.method,
      path: route.path,
      summary: route.summary,
      description: `Co-Host session, or API Token with ${scope} scope${scope === "admin" ? "" : " or higher"}.`,
      security: [{ CoHostCookie: [] }, { BearerAuth: [] }],
      request: {
        params: params(route.path),
        query: route.query,
        headers: route.method === "post" ? z.object({ "Idempotency-Key": z.string().max(128).optional() }) : undefined,
        body: route.body && { required: true, content: json(route.body) },
      },
      responses: {
        [route.status ?? 200]: { description: "Success", content: json(route.response) },
        ...Object.fromEntries(
          [...route.errors]
            .sort((a, b) => a - b)
            .map((status) => [status, { description: ERRORS[status], content: json(ApiErrorEnvelopeSchema) }]),
        ),
      },
    });
  }
}
