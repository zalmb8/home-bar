// CMP-005 gated media delivery (CTR-007, ADR-003 §4). Every request is authenticated before
// anything else is read, and a Promotion Display is refused (403) before existence is revealed.
import { finished, Readable } from "node:stream";

import { getMediaBlobStore, type MediaBlobStore } from "@/lib/media/blob-store";
import {
  AppError,
  badRequest,
  forbidden,
  notFound,
  serviceUnavailable,
  toErrorResponse,
} from "@/lib/http/errors";
import { buildGatedMediaHeaders } from "@/lib/http/headers";
import { authenticateRequest } from "@/modules/access/auth-middleware";
import { getUserProfilePublic } from "@/modules/access/projections";
import type { AuthContext, RoutePolicy } from "@/modules/access/types";
import { getMediaEligibility, listMakeableCocktailsWithHeroAndKeyIngredients } from "@/modules/catalog/projections";
import { getGatePreviewMediaEligibility } from "@/modules/catalog/read-service";
import { getExcludedCocktailIds, isCocktailExcludedFromPromotion } from "@/modules/promotion/projections";
import { getAvatarReviewVisibility } from "@/modules/reviews/projections";

import { logSafeMediaKey } from "./log-safe-key";

export const MEDIA_ROUTE_POLICY = {
  allowedPrincipals: ["GUEST_PASS", "BAR_GUEST_AUTH_UNLOCKED", "COHOST_BROWSER", "DISPLAY_SESSION", "API_TOKEN"],
  requiredApiTokenScope: "read",
  isPromotionRoute: false,
  isCheckIn: false,
  rateLimitBucket: "api_read",
  failureMode: "api_json",
} satisfies RoutePolicy;

/** The House Code gate's teaser images (ADR-0003). Displays and API Tokens are not admitted. */
export const GATE_PREVIEW_MEDIA_ROUTE_POLICY = {
  allowedPrincipals: ["ANONYMOUS", "BAR_GUEST_AUTH_LOCKED", "GUEST_PASS", "BAR_GUEST_AUTH_UNLOCKED", "COHOST_BROWSER"],
  isPromotionRoute: false,
  isCheckIn: false,
  rateLimitBucket: "gate_preview_media",
  failureMode: "api_json",
} satisfies RoutePolicy;

export interface MediaStreamingDeps {
  getMediaEligibility: typeof getMediaEligibility;
  isCocktailExcludedFromPromotion: typeof isCocktailExcludedFromPromotion;
  getExcludedCocktailIds: typeof getExcludedCocktailIds;
  listMakeableCocktailsWithHeroAndKeyIngredients: typeof listMakeableCocktailsWithHeroAndKeyIngredients;
  getUserProfilePublic: typeof getUserProfilePublic;
  getAvatarReviewVisibility: typeof getAvatarReviewVisibility;
  getGatePreviewMediaEligibility: typeof getGatePreviewMediaEligibility;
  /** Defaults to the configured store, resolved only when bytes are needed. */
  blobStore?: MediaBlobStore;
}

const LIVE_DEPS: MediaStreamingDeps = {
  getMediaEligibility,
  isCocktailExcludedFromPromotion,
  getExcludedCocktailIds,
  listMakeableCocktailsWithHeroAndKeyIngredients,
  getUserProfilePublic,
  getAvatarReviewVisibility,
  getGatePreviewMediaEligibility,
};

const UUID_V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const AVATAR_HASH = /^[0-9a-f]{16}$/;

type Variant = "thumb" | "detail" | "display";
const isVariant = (value: string): value is Variant =>
  value === "thumb" || value === "detail" || value === "display";

/** RFC 9110 §13.1.2: a list of entity tags compared weakly, or `*`. */
export function matchesIfNoneMatch(header: string | null, etag: string): boolean {
  if (header === null) return false;
  if (header.trim() === "*") return true;
  return header.split(",").some((candidate) => candidate.trim().replace(/^W\//, "") === etag);
}

/** What a caller is cleared to receive. */
interface MediaObject {
  key: string;
  etag: string;
  byteSize?: number;
  maxAgeSeconds?: number;
  /** A missing object is a 503, not a 404. */
  missingIsUnavailable?: boolean;
}

function logStorage(event: string, requestId: string, key: string, error?: unknown): void {
  // The name only: a storage error message can carry the bucket hostname.
  const name = error instanceof Error ? ` error=${error.name}` : "";
  console.error(`[media] ${event} requestId=${requestId} key=${logSafeMediaKey(key)}${name}`);
}

/**
 * Pipes the stored object to the client one chunk per pull, releasing it at once if the client goes
 * away. Not Readable.toWeb: seen on Node 22, a cancel with chunks still buffered makes it enqueue
 * on the closed stream, which is an uncaughtException.
 */
function streamBody(source: Readable, signal: AbortSignal): ReadableStream<Uint8Array> {
  const chunks: AsyncIterator<Uint8Array> = source[Symbol.asyncIterator]();
  const abort = () => void source.destroy();
  signal.addEventListener("abort", abort, { once: true });
  // Also listens for errors, so one raised before the first pull cannot go unhandled.
  finished(source, () => signal.removeEventListener("abort", abort));
  if (signal.aborted) abort();
  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        // Rejects, erroring the response, if the source failed or was destroyed.
        const next = await chunks.next();
        if (next.done) controller.close();
        else controller.enqueue(next.value);
      },
      cancel: abort,
    },
    // Nothing is read ahead of the client.
    { highWaterMark: 0 },
  );
}

async function deliver(
  request: Request,
  auth: AuthContext,
  object: MediaObject,
  deps: MediaStreamingDeps,
): Promise<Response> {
  const headersFor = (opts: { byteSize?: number; is304?: boolean }) => {
    const headers = buildGatedMediaHeaders(auth.requestId, object.etag, {
      ...opts,
      maxAgeSeconds: object.maxAgeSeconds,
      rateLimitHeaders: auth.rateLimitHeaders,
    });
    for (const value of auth.setCookieHeaders) headers.append("set-cookie", value);
    return headers;
  };

  if (matchesIfNoneMatch(request.headers.get("if-none-match"), object.etag)) {
    return new Response(null, { status: 304, headers: headersFor({ is304: true }) });
  }
  // Next.js answers HEAD with the GET handler; an opened object would never be read or closed.
  if (request.method === "HEAD") {
    return new Response(null, { status: 200, headers: headersFor({ byteSize: object.byteSize }) });
  }

  let stored;
  try {
    stored = await (deps.blobStore ?? getMediaBlobStore()).getStream(object.key, { signal: request.signal });
  } catch (error) {
    // A client that left cancels the read, which is not a storage fault.
    if (!request.signal.aborted) logStorage("storage_read_failed", auth.requestId, object.key, error);
    throw serviceUnavailable();
  }
  if (stored === null) {
    logStorage("object_missing", auth.requestId, object.key);
    // A display must back off, not treat the gap as a reason to drop its cached deck.
    throw object.missingIsUnavailable || auth.principalType === "DISPLAY_SESSION" ? serviceUnavailable() : notFound();
  }
  const headers = headersFor({ byteSize: stored.contentLength ?? object.byteSize });
  return new Response(streamBody(stored.stream, request.signal), { status: 200, headers });
}

/** Authenticates first, then turns every later failure into an envelope that keeps the auth headers. */
async function gated(
  request: Request,
  run: (auth: AuthContext) => Promise<Response>,
  policy: RoutePolicy = MEDIA_ROUTE_POLICY,
): Promise<Response> {
  const result = await authenticateRequest(request, policy);
  if (!result.ok) return result.response;
  const { auth } = result;
  try {
    return await run(auth);
  } catch (error) {
    let failure = error;
    if (!(error instanceof AppError)) {
      console.error(
        `[media] request_failed requestId=${auth.requestId} error=${error instanceof Error ? error.name : typeof error}`,
      );
      failure = serviceUnavailable();
    }
    const headers = new Headers(auth.rateLimitHeaders);
    for (const value of auth.setCookieHeaders) headers.append("set-cookie", value);
    return toErrorResponse(failure, auth.requestId, headers);
  }
}

export function handleCocktailPhotoMediaRequest(
  request: Request,
  params: { photoId: string; variant: string },
  overrides: Partial<MediaStreamingDeps> = {},
): Promise<Response> {
  const deps = { ...LIVE_DEPS, ...overrides };
  return gated(request, async (auth) => {
    const { variant } = params;
    const display = auth.principalType === "DISPLAY_SESSION";
    // A display gets the same 403 for a bad path as for an ineligible photo, so it cannot probe.
    const refuse = () => forbidden("FORBIDDEN_SCOPE");
    if (display && variant !== "display") throw refuse();
    if (!UUID_V7.test(params.photoId) || !isVariant(variant)) {
      throw display ? refuse() : badRequest("The photo id or variant is invalid.");
    }
    const photoId = params.photoId.toLowerCase();
    const photo = await deps.getMediaEligibility(photoId);
    if (display) {
      if (!photo || !photo.isHero || !photo.isMakeable) throw refuse();
      if (await deps.isCocktailExcludedFromPromotion(photo.cocktailId)) throw refuse();
    }
    if (!photo) throw notFound();
    const { key, byteSize } = photo.variants[variant];
    return deliver(request, auth, { key, byteSize, etag: `"c-${photoId}-${variant}"` }, deps);
  });
}

/** True only if the user has a High-Rater Comment on a cocktail now in the Promotion Deck. */
async function isDeckCommentAuthor(userId: string, deps: MediaStreamingDeps): Promise<boolean> {
  const { eligibleHighRaterCocktailIds } = await deps.getAvatarReviewVisibility(userId);
  if (eligibleHighRaterCocktailIds.length === 0) return false;
  const excluded = await deps.getExcludedCocktailIds();
  const candidates = eligibleHighRaterCocktailIds.filter((id) => !excluded.has(id));
  if (candidates.length === 0) return false;
  // No includeCocktailIds: only Makeable cocktails with a Hero Photo may come back.
  const deck = new Set((await deps.listMakeableCocktailsWithHeroAndKeyIngredients()).map((c) => c.cocktailId));
  return candidates.some((id) => deck.has(id));
}

async function maySeeAvatar(auth: AuthContext, userId: string, deps: MediaStreamingDeps): Promise<boolean> {
  if (auth.principalType === "DISPLAY_SESSION") return isDeckCommentAuthor(userId, deps);
  if (auth.principalType === "COHOST_BROWSER" || auth.apiTokenScope === "admin") return true;
  if (auth.principalType === "BAR_GUEST_AUTH_UNLOCKED" && auth.userProfileId === userId) return true;
  return (await deps.getAvatarReviewVisibility(userId)).hasVisibleReview;
}

export function handleAvatarMediaRequest(
  request: Request,
  params: { userId: string; avatarHash16: string },
  overrides: Partial<MediaStreamingDeps> = {},
): Promise<Response> {
  const deps = { ...LIVE_DEPS, ...overrides };
  return gated(request, async (auth) => {
    const { avatarHash16 } = params;
    const display = auth.principalType === "DISPLAY_SESSION";
    const absent = () => (display ? forbidden("FORBIDDEN_SCOPE") : notFound());
    if (!UUID_V7.test(params.userId) || !AVATAR_HASH.test(avatarHash16)) {
      throw display ? forbidden("FORBIDDEN_SCOPE") : badRequest("The user id or avatar hash is invalid.");
    }
    const userId = params.userId.toLowerCase();
    const profile = await deps.getUserProfilePublic(userId);
    if (!profile || profile.avatarHash16 !== avatarHash16) throw absent();
    if (!(await maySeeAvatar(auth, userId, deps))) throw absent();
    const key = `avatars/${userId}/${avatarHash16}.webp`;
    return deliver(request, auth, { key, etag: `"a-${avatarHash16}"` }, deps);
  });
}

/** Every refusal is the same 404, decided before any `304` or storage read, so nothing can be probed. */
export function handleGatePreviewMediaRequest(
  request: Request,
  params: { photoId: string },
  overrides: Partial<MediaStreamingDeps> = {},
): Promise<Response> {
  const deps = { ...LIVE_DEPS, ...overrides };
  return gated(
    request,
    async (auth) => {
      if (!UUID_V7.test(params.photoId)) throw notFound();
      const photoId = params.photoId.toLowerCase();
      const photo = await deps.getGatePreviewMediaEligibility(photoId, undefined, auth.requestId);
      if (!photo) throw notFound();
      const { key, byteSize } = photo;
      const etag = `"gp-${photoId}-thumb"`;
      return deliver(request, auth, { key, byteSize, etag, maxAgeSeconds: 60, missingIsUnavailable: true }, deps);
    },
    GATE_PREVIEW_MEDIA_ROUTE_POLICY,
  );
}
