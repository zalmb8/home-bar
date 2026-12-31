// Handler-free OpenAPI registrations of the STR-016 gated media routes (CTR-007).
import { z } from "zod";

import { ApiErrorEnvelopeSchema, openApiRegistry } from "@/lib/openapi/registry";

const SECURITY: Record<string, string[]>[] = [
  { GuestPassCookie: [] },
  { CoHostCookie: [] },
  { DisplaySessionCookie: [] },
  { BearerAuth: [] },
];

const CACHING =
  "Authorization runs before If-None-Match. A 200 or 304 carries " +
  "Cache-Control: private, max-age=900, must-revalidate and a strong ETag.";

const ERRORS = {
  400: "Malformed path parameter (never sent to a Promotion Display Session).",
  401: "Missing, expired or revoked credential.",
  403: "Outside the caller's scope, including anything a Promotion Display Session may not see.",
  404: "No such media, or not visible to the caller.",
  429: "API Token rate limit exceeded.",
  503: "Storage or a dependency is temporarily unavailable.",
} as const;

interface MediaRoute {
  path: string;
  summary: string;
  description: string;
  params: z.ZodObject;
  security?: Record<string, string[]>[];
  errors?: Partial<Record<keyof typeof ERRORS, string>>;
}

const ROUTES: MediaRoute[] = [
  {
    path: "/api/v1/media/cocktails/{photoId}/{variant}",
    summary: "Stream one derivative of a Cocktail Photo.",
    description:
      `${CACHING} API Tokens need read scope or higher. A Promotion Display Session may fetch only the ` +
      "display variant of the Hero Photo of a Makeable, non-excluded Cocktail.",
    params: z.object({ photoId: z.uuidv7(), variant: z.enum(["thumb", "detail", "display"]) }),
  },
  {
    path: "/api/v1/media/avatars/{userId}/{avatarHash16}",
    summary: "Stream a reviewer's stored avatar.",
    description:
      `${CACHING} Guests and read or write API Tokens see authors of visible Reviews (a signed-in guest ` +
      "also sees their own). Co-Hosts and admin API Tokens see every stored avatar. A Promotion Display " +
      "Session sees only authors of High-Rater Comments in the Promotion Deck.",
    params: z.object({ userId: z.uuidv7(), avatarHash16: z.string().regex(/^[0-9a-f]{16}$/) }),
  },
  {
    path: "/api/v1/media/gate-preview/{photoId}",
    summary: "Stream the thumbnail of a Hero Photo shown in the House Code gate teaser.",
    description:
      "Open without a credential. Only the `thumb` variant of the Hero Photos of the at most three Makeable " +
      "Cocktails in the teaser; every other id, including a malformed one, is the same 404. Authorization and " +
      "eligibility run before If-None-Match. A 200 or 304 carries Cache-Control: private, max-age=60, " +
      "must-revalidate and a strong ETag. API Tokens and Promotion Display Sessions are refused.",
    params: z.object({ photoId: z.uuidv7() }),
    // The empty requirement is anonymous access.
    security: [{}, { GuestPassCookie: [] }, { CoHostCookie: [] }],
    errors: {
      401: "Invalid, expired or revoked API Token or Promotion Display Session.",
      403: "An API Token or a Promotion Display Session.",
      404: "Not a photo in the gate teaser.",
      429: "Per-address rate limit exceeded.",
    },
  },
];

export function registerMediaRoutes(): void {
  for (const route of ROUTES) {
    openApiRegistry.registerPath({
      method: "get",
      path: route.path,
      summary: route.summary,
      description: route.description,
      security: route.security ?? SECURITY,
      request: {
        params: route.params,
        headers: z.object({ "If-None-Match": z.string().optional() }),
      },
      responses: {
        200: {
          description: "The image bytes.",
          content: { "image/webp": { schema: { type: "string", format: "binary" } } },
        },
        304: { description: "The cached copy is current. Empty body." },
        ...Object.fromEntries(
          // A route with its own error list has no 400.
          Object.entries(route.errors ? { ...route.errors, 503: ERRORS[503] } : ERRORS).map(([status, description]) => [
            status,
            { description, content: { "application/json": { schema: ApiErrorEnvelopeSchema } } },
          ]),
        ),
      },
    });
  }
}
