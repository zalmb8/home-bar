// STR-031 Promotion Deck, preview and settings (CTR-006, DOM-006, ADR-004).
import { createHash } from "node:crypto";

import { asc, eq, sql } from "drizzle-orm";
import { z } from "zod";

import { db, guardedTransaction, type DbClient, type DbExecutor } from "@/db";
import {
  PROMOTION_SETTINGS_SINGLETON_ID,
  promotionCocktailOverrides,
  promotionModeSettings,
  type NewPromotionCocktailOverrideRow,
} from "@/db/schema/promotion";
import { AppError, conflict, serviceUnavailable, validationError, type ValidationFieldIssue } from "@/lib/http/errors";
import { formatUtcIso } from "@/lib/http/headers";
import { accessRoute, isTransientDbError } from "@/modules/access/access-service";
import { mintRollingQrTokensForDeck } from "@/modules/access/projections";
import { failClosed as failClosedWithCause, logDbWarning } from "@/modules/access/rate-limit";
import type { AuthContext } from "@/modules/access/types";
import {
  listMakeableCocktailsWithHeroAndKeyIngredients,
  lockCocktailsForKeyShare,
  type PromotionCandidateCocktail,
  type PromotionCandidateHeroPhoto,
} from "@/modules/catalog/projections";
import { getAggregateRatings, getEligibleHighRaterComments } from "@/modules/reviews/projections";
import { DECK_ROUTE_POLICY, updateSettingsBody } from "./openapi-promotion";
import { ensurePromotionModeSettings } from "./projections";

export interface PromotionDeps {
  db: DbClient;
  /** Unix seconds. */
  clock: () => number;
  listMakeableCocktailsWithHeroAndKeyIngredients: typeof listMakeableCocktailsWithHeroAndKeyIngredients;
  lockCocktailsForKeyShare: typeof lockCocktailsForKeyShare;
  getAggregateRatings: typeof getAggregateRatings;
  getEligibleHighRaterComments: typeof getEligibleHighRaterComments;
  mintRollingQrTokensForDeck: typeof mintRollingQrTokensForDeck;
}

const resolveDeps = (overrides: Partial<PromotionDeps>): PromotionDeps => ({
  db,
  clock: () => Math.floor(Date.now() / 1000),
  listMakeableCocktailsWithHeroAndKeyIngredients,
  lockCocktailsForKeyShare,
  getAggregateRatings,
  getEligibleHighRaterComments,
  mintRollingQrTokensForDeck,
  ...overrides,
});

export interface RotationSettings {
  slideDurationSeconds: number;
  rotateCommentsWithinSlide: boolean;
  commentRotationSeconds: number;
}

export interface IneligiblePinnedCocktail {
  cocktailId: string;
  name: string;
  pinOrder: number;
  reasons: ("NOT_MAKEABLE" | "NO_HERO_PHOTO")[];
}

export interface PromotionSettings {
  rotationSettings: RotationSettings;
  pinnedCocktailIds: string[];
  excludedCocktailIds: string[];
  ineligiblePinnedCocktails: IneligiblePinnedCocktail[];
  updatedAt: string;
}

// SQLSTATE: five characters, at least one of them a digit, so that errno names such as EPERM do not count.
const SQLSTATE = /^(?=.*[0-9])[0-9A-Z]{5}$/;

/** Drizzle wraps the driver error, so the cause chain is searched. */
function isDbError(error: unknown): boolean {
  if (isTransientDbError(error)) return true;
  let current = error;
  for (let depth = 0; current instanceof Error && depth < 4; depth++) {
    const { code } = current as { code?: unknown };
    if (typeof code === "string" && SQLSTATE.test(code)) return true;
    current = current.cause;
  }
  return false;
}

/** Any PostgreSQL failure, not only a transient one, becomes a retryable 503. */
async function failClosed<T>(requestId: string, work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof AppError || !isDbError(error)) throw error;
    logDbWarning("promotion_database_unavailable", error, requestId);
    throw serviceUnavailable();
  }
}

const compareAscii = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const compareByName = (a: PromotionCandidateCocktail, b: PromotionCandidateCocktail): number =>
  compareAscii(a.name.toLowerCase(), b.name.toLowerCase()) || compareAscii(a.cocktailId, b.cocktailId);

const rotationOf = (row: RotationSettings): RotationSettings => ({
  slideDurationSeconds: row.slideDurationSeconds,
  rotateCommentsWithinSlide: row.rotateCommentsWithinSlide,
  commentRotationSeconds: row.commentRotationSeconds,
});

/** One snapshot, so `updatedAt` always belongs to the overrides returned with it. */
async function loadCuration(database: DbClient, requestId: string) {
  const read = () =>
    guardedTransaction(
      async (tx) => {
        const [settings] = await tx
          .select()
          .from(promotionModeSettings)
          .where(eq(promotionModeSettings.id, PROMOTION_SETTINGS_SINGLETON_ID));
        const overrides = await tx
          .select()
          .from(promotionCocktailOverrides)
          .orderBy(asc(promotionCocktailOverrides.pinOrder), asc(promotionCocktailOverrides.cocktailId));
        return { settings, overrides };
      },
      { isolationLevel: "repeatable read", accessMode: "read only" },
      database,
    );

  let { settings, overrides } = await read();
  if (!settings) {
    await ensurePromotionModeSettings(database);
    ({ settings, overrides } = await read());
  }
  if (!settings) throw failClosedWithCause("PROMOTION_SETTINGS_MISSING", requestId);

  const pinned = new Map<string, number>();
  const excluded: string[] = [];
  for (const row of overrides) {
    if (row.overrideType === "pinned") pinned.set(row.cocktailId, row.pinOrder!);
    else excluded.push(row.cocktailId);
  }
  return {
    rotationSettings: rotationOf(settings),
    updatedAt: formatUtcIso(settings.updatedAt),
    pinned,
    excluded: excluded.sort(compareAscii),
  };
}

/** `pinned` iterates in pin order. */
function ineligiblePins(
  pinned: ReadonlyMap<string, number>,
  candidates: readonly PromotionCandidateCocktail[],
): IneligiblePinnedCocktail[] {
  const byId = new Map(candidates.map((candidate) => [candidate.cocktailId, candidate]));
  const result: IneligiblePinnedCocktail[] = [];
  for (const [cocktailId, pinOrder] of pinned) {
    const candidate = byId.get(cocktailId);
    if (!candidate) continue;
    const reasons: IneligiblePinnedCocktail["reasons"] = [];
    if (!candidate.isMakeable) reasons.push("NOT_MAKEABLE");
    if (candidate.heroPhoto === null) reasons.push("NO_HERO_PHOTO");
    if (reasons.length > 0) result.push({ cocktailId, name: candidate.name, pinOrder, reasons });
  }
  return result;
}

type EligibleCocktail = PromotionCandidateCocktail & { heroPhoto: PromotionCandidateHeroPhoto };

/** Everything the deck and the preview share. Callers must have authorized the request (STR-019 SEC-N2). */
async function assemble(deps: PromotionDeps, requestId: string) {
  const curation = await loadCuration(deps.db, requestId);
  const { pinned } = curation;
  const excluded = new Set(curation.excluded);
  const candidates = await deps.listMakeableCocktailsWithHeroAndKeyIngredients(
    { includeCocktailIds: [...pinned.keys()] },
    deps.db,
  );
  const eligible = candidates.filter(
    (c): c is EligibleCocktail => c.isMakeable && c.heroPhoto !== null && !excluded.has(c.cocktailId),
  );
  const ordered = [
    ...eligible
      .filter((c) => pinned.has(c.cocktailId))
      .sort((a, b) => pinned.get(a.cocktailId)! - pinned.get(b.cocktailId)! || compareByName(a, b)),
    ...eligible.filter((c) => !pinned.has(c.cocktailId)).sort(compareByName),
  ];
  const ids = ordered.map((c) => c.cocktailId);
  const [ratings, comments] =
    ids.length === 0
      ? [new Map<string, never>(), new Map<string, never>()]
      : await Promise.all([
          deps.getAggregateRatings(ids, deps.db),
          deps.getEligibleHighRaterComments(ids, deps.db),
        ]);

  const slides = ordered.map((c) => ({
    cocktailId: c.cocktailId,
    name: c.name,
    description: c.description,
    isPinned: pinned.has(c.cocktailId),
    tags: c.tags,
    keyIngredients: c.keyIngredients,
    heroPhoto: c.heroPhoto,
    aggregateRating: ratings.get(c.cocktailId) ?? { averageRating: null, reviewCount: 0 },
    highRaterComments: comments.get(c.cocktailId) ?? [],
  }));
  return {
    rotationSettings: curation.rotationSettings,
    excludedCount: excluded.size,
    ineligiblePinnedCocktails: ineligiblePins(pinned, candidates),
    slides,
  };
}

const withoutThumb = ({ photoId, displayUrl, width, height }: PromotionCandidateHeroPhoto) => ({
  photoId,
  displayUrl,
  width,
  height,
});

async function buildDeck(auth: AuthContext, deps: PromotionDeps) {
  const assembled = await assemble(deps, auth.requestId);
  const minted = await deps.mintRollingQrTokensForDeck(
    deps.db,
    auth,
    assembled.slides.map((slide) => slide.cocktailId),
    deps.clock(),
  );
  const slides = assembled.slides.map((slide) => ({ ...slide, heroPhoto: withoutThumb(slide.heroPhoto) }));
  // serverTime and the tokens are left out, so the tag holds for a whole bucket. The comment text and
  // rating are included because updatedAt alone cannot tell two edits in one second apart (VER-005 DI-N1).
  const etagPayload = {
    accessEpoch: minted.accessEpoch,
    bucketId: minted.bucketId,
    rotationSettings: assembled.rotationSettings,
    slides,
  };
  const deckVersion = `deck-${createHash("sha256").update(JSON.stringify(etagPayload)).digest("hex").slice(0, 16)}`;
  return {
    deckVersion,
    serverTime: minted.serverTime,
    qrTokenExpiresAt: minted.expiresAt,
    rotationSettings: assembled.rotationSettings,
    standbyQrUrl: minted.standby.redeemUrl,
    slides: slides.map((slide) => ({ ...slide, qrUrl: minted.byCocktailId.get(slide.cocktailId)!.redeemUrl })),
  };
}

export function matchesIfNoneMatch(header: string | null, etag: string): boolean {
  if (header === null) return false;
  return header.split(",").some((candidate) => {
    // Compared weakly (RFC 9110 §13.1.2): a compressing proxy may hand the tag back as W/.
    const tag = candidate.trim().replace(/^W\//, "");
    return tag === "*" || tag === etag;
  });
}

/** `GET /api/v1/promotion/deck`, including the conditional 304. */
export async function handleDeckRequest(request: Request, overrides: Partial<PromotionDeps> = {}): Promise<Response> {
  let etag = "";
  const response = await accessRoute(request, DECK_ROUTE_POLICY, async (auth) => {
    const deps = resolveDeps(overrides);
    const body = await failClosed(auth.requestId, () => buildDeck(auth, deps));
    etag = `"${body.deckVersion}"`;
    return { body };
  });
  if (!response.ok) return response;

  const headers = new Headers(response.headers);
  headers.set("ETag", etag);
  headers.set("Cache-Control", "private, no-cache");
  headers.set("Vary", "Cookie");
  if (!matchesIfNoneMatch(request.headers.get("if-none-match"), etag)) {
    return new Response(response.body, { status: 200, headers });
  }
  headers.delete("Content-Type");
  return new Response(null, { status: 304, headers });
}

/** Zero-token by construction: nothing here reaches the minting dependency. */
export async function getDeckPreview(requestId: string, overrides: Partial<PromotionDeps> = {}) {
  const deps = resolveDeps(overrides);
  const assembled = await failClosed(requestId, () => assemble(deps, requestId));
  return {
    generatedAt: formatUtcIso(new Date(deps.clock() * 1000)),
    qrTokenExpiresAt: null,
    standbyQrUrl: null,
    rotationSettings: assembled.rotationSettings,
    eligibleCount: assembled.slides.length,
    excludedCount: assembled.excludedCount,
    slides: assembled.slides.map((slide) => ({ ...slide, qrUrl: null })),
    ineligiblePinnedCocktails: assembled.ineligiblePinnedCocktails,
  };
}

export async function getPromotionSettings(
  requestId: string,
  overrides: Partial<PromotionDeps> = {},
): Promise<PromotionSettings> {
  const deps = resolveDeps(overrides);
  return failClosed(requestId, async () => {
    const curation = await loadCuration(deps.db, requestId);
    const pinnedCocktailIds = [...curation.pinned.keys()];
    const candidates =
      pinnedCocktailIds.length === 0
        ? []
        : await deps.listMakeableCocktailsWithHeroAndKeyIngredients(
            { includeCocktailIds: pinnedCocktailIds },
            deps.db,
          );
    return {
      rotationSettings: curation.rotationSettings,
      pinnedCocktailIds,
      excludedCocktailIds: curation.excluded,
      ineligiblePinnedCocktails: ineligiblePins(curation.pinned, candidates),
      updatedAt: curation.updatedAt,
    };
  });
}

const timestampToken = z.iso.datetime();

function parseUpdate(body: unknown, ifMatch: string | null) {
  // A Zod failure is rendered by the route wrapper as 422 with details.fields.
  const input = updateSettingsBody.parse(body);
  // Lowercased, as PostgreSQL returns them, so no spelling slips past the checks below.
  const pinned = input.pinnedCocktailIds.map((id) => id.toLowerCase());
  const excluded = input.excludedCocktailIds.map((id) => id.toLowerCase());
  const issues: ValidationFieldIssue[] = [];

  const unique = (field: string, ids: string[]) => {
    const seen = new Set<string>();
    ids.forEach((id, index) => {
      if (seen.has(id)) issues.push({ field: `${field}.${index}`, code: "duplicate", message: "Duplicate id." });
      seen.add(id);
    });
    return seen;
  };
  const pinnedSet = unique("pinnedCocktailIds", pinned);
  unique("excludedCocktailIds", excluded);
  excluded.forEach((id, index) => {
    if (pinnedSet.has(id)) {
      issues.push({
        field: `excludedCocktailIds.${index}`,
        code: "pinned_and_excluded",
        message: "A cocktail cannot be both pinned and excluded.",
      });
    }
  });

  let headerToken: string | undefined;
  if (ifMatch !== null) {
    const raw = ifMatch.trim().replace(/^"(.*)"$/, "$1");
    if (timestampToken.safeParse(raw).success) headerToken = formatUtcIso(new Date(raw));
    else issues.push({ field: "If-Match", code: "invalid_format", message: "Must be a quoted ISO-8601 UTC time." });
  }
  const bodyToken =
    input.expectedUpdatedAt === undefined ? undefined : formatUtcIso(new Date(input.expectedUpdatedAt));
  if (headerToken !== undefined && bodyToken !== undefined && headerToken !== bodyToken) {
    issues.push({ field: "expectedUpdatedAt", code: "mismatch", message: "Does not agree with If-Match." });
  }
  if (issues.length > 0) throw validationError(issues);

  return {
    rotationSettings: rotationOf(input.rotationSettings),
    pinned,
    excluded,
    expected: headerToken ?? bodyToken,
  };
}

/**
 * READ COMMITTED: `ensurePromotionModeSettings` uses ON CONFLICT DO NOTHING, which raises 40001 under
 * a stricter level (STR-030 DI-N1). The row lock serializes concurrent saves.
 */
async function writeSettings(input: ReturnType<typeof parseUpdate>, tx: DbExecutor, deps: PromotionDeps) {
  await ensurePromotionModeSettings(tx);
  const singleton = eq(promotionModeSettings.id, PROMOTION_SETTINGS_SINGLETON_ID);
  const [current] = await tx.select().from(promotionModeSettings).where(singleton).for("update");
  const currentUpdatedAt = formatUtcIso(current!.updatedAt);
  if (input.expected !== undefined && input.expected !== currentUpdatedAt) {
    throw conflict("CONFLICT", "Promotion Mode settings changed since they were read.", { currentUpdatedAt });
  }

  const allIds = [...input.pinned, ...input.excluded];
  // Before the overrides are replaced: re-inserting one needs this lock, while deleteCocktail holds the
  // cocktail and waits for the override, which deadlocks. A delete that wins shows up as unknown below.
  await deps.lockCocktailsForKeyShare(allIds, tx);
  const candidates =
    allIds.length === 0
      ? []
      : await deps.listMakeableCocktailsWithHeroAndKeyIngredients({ includeCocktailIds: allIds }, tx);
  const known = new Set(candidates.map((candidate) => candidate.cocktailId));
  const unknown = (field: string, ids: string[]) =>
    ids.flatMap((id, index) =>
      known.has(id) ? [] : [{ field: `${field}.${index}`, code: "unknown_cocktail", message: "No such cocktail." }],
    );
  const issues = [...unknown("pinnedCocktailIds", input.pinned), ...unknown("excludedCocktailIds", input.excluded)];
  if (issues.length > 0) throw validationError(issues);

  // Saves within one second still get distinct tokens, because formatUtcIso drops the fraction.
  const [saved] = await tx
    .update(promotionModeSettings)
    .set({
      ...input.rotationSettings,
      updatedAt: sql`date_trunc('second', GREATEST(NOW(), ${promotionModeSettings.updatedAt} + INTERVAL '1 second'))`,
    })
    .where(singleton)
    .returning({ updatedAt: promotionModeSettings.updatedAt });
  const { updatedAt } = saved!;

  await tx.delete(promotionCocktailOverrides);
  const rows: NewPromotionCocktailOverrideRow[] = [
    ...input.pinned.map((cocktailId, pinOrder) => ({ cocktailId, overrideType: "pinned" as const, pinOrder, updatedAt })),
    ...input.excluded.map((cocktailId) => ({
      cocktailId,
      overrideType: "excluded" as const,
      pinOrder: null,
      updatedAt,
    })),
  ];
  if (rows.length > 0) await tx.insert(promotionCocktailOverrides).values(rows);
  return { updatedAt, candidates };
}

/** `body` must already be read, so a slow client holds neither a transaction nor the row lock. */
export async function updatePromotionSettings(
  requestId: string,
  body: unknown,
  ifMatch: string | null,
  overrides: Partial<PromotionDeps> = {},
): Promise<PromotionSettings> {
  const input = parseUpdate(body, ifMatch);
  const deps = resolveDeps(overrides);
  const { updatedAt, candidates } = await failClosed(requestId, () =>
    guardedTransaction((tx) => writeSettings(input, tx, deps), { isolationLevel: "read committed" }, deps.db),
  );
  return {
    rotationSettings: input.rotationSettings,
    pinnedCocktailIds: input.pinned,
    excludedCocktailIds: [...input.excluded].sort(compareAscii),
    // From the rows read inside the transaction, so a committed save cannot be reported as a failure.
    ineligiblePinnedCocktails: ineligiblePins(
      new Map(input.pinned.map((id, pinOrder) => [id, pinOrder])),
      candidates,
    ),
    updatedAt: formatUtcIso(updatedAt),
  };
}
