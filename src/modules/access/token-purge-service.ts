// CMP-001 API Token management and Step-2 guest purge (CTR-002, DOM-001, DOM-002, STR-011).
// Nothing here logs, so raw tokens and verified emails cannot reach the log.
import { and, count, desc, eq, gt, isNotNull, isNull, lte, ne, or, type SQL } from "drizzle-orm";
import { v7 as uuidv7 } from "uuid";
import type { z } from "zod";

import { getDb } from "@/db";
import { apiTokens, userProfiles, userSessions } from "@/db/schema/access";
import { getEnv } from "@/env";
import { badRequest, conflict, notFound, validationError } from "@/lib/http/errors";
import { toIsoUtcSeconds } from "@/lib/http/headers";
import { buildPaginatedResponse } from "@/lib/http/pagination";
import { enqueueMediaDeletions, triggerOutboxDrain } from "@/modules/media/outbox";
import { getUserReviewAndHideCounts } from "@/modules/reviews/projections";
import { generateApiToken } from "./crypto";
import { guardedTransaction } from "./idempotency";
import { TOKEN_TTL, type createTokenBody, type tokenStatusFilter } from "./openapi-tokens";
import type { ApiTokenScope, AuthContext } from "./types";

const UUID_V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const iso = (date: Date | null) => date && toIsoUtcSeconds(date);

/** The only place a token's lifetime is decided. Out-of-range input is rejected, never clamped. */
function resolveExpiry(input: z.infer<typeof createTokenBody>, now: Date): Date {
  const { ttlSeconds, expiresAt } = input;
  const range = `between ${TOKEN_TTL.min} and ${TOKEN_TTL.max} seconds`;
  if (ttlSeconds !== undefined && expiresAt !== undefined) {
    const message = `Supply only one of ttlSeconds and expiresAt, ${range}`;
    throw validationError(["ttlSeconds", "expiresAt"].map((field) => ({ field, code: "mutually_exclusive", message })));
  }
  const expiry = expiresAt === undefined
    ? new Date(now.getTime() + (ttlSeconds ?? TOKEN_TTL.default) * 1000)
    : new Date(expiresAt);
  const lifetime = (expiry.getTime() - now.getTime()) / 1000;
  // Negated so that NaN, from a ttlSeconds too large for a Date, is rejected too.
  if (!(lifetime >= TOKEN_TTL.min && lifetime <= TOKEN_TTL.max)) {
    const field = expiresAt === undefined ? "ttlSeconds" : "expiresAt";
    throw validationError([{ field, code: "out_of_range", message: `${field} must give a lifetime ${range}` }]);
  }
  return expiry;
}

/** The raw token exists only in the returned value: it is never stored, so it cannot be shown again. */
export async function createApiToken(auth: AuthContext, input: z.infer<typeof createTokenBody>) {
  const now = new Date();
  const expiresAt = resolveExpiry(input, now);
  const { rawToken, tokenPrefix, maskedToken, tokenHash } = generateApiToken();
  const id = uuidv7();
  const createdByDisplayName = auth.displayName!;
  await getDb().insert(apiTokens).values({
    id,
    tokenPrefix,
    tokenHash,
    label: input.label,
    scope: input.scope,
    deploymentGen: getEnv().API_TOKEN_GENERATION,
    createdByUserId: auth.userProfileId,
    createdByDisplayName,
    createdAt: now,
    expiresAt,
    lastUsedAt: null,
    revokedAt: null,
    revokedReason: null,
  });
  return {
    id,
    label: input.label,
    token: rawToken,
    tokenPrefix,
    maskedToken,
    scope: input.scope,
    status: "active",
    createdAt: toIsoUtcSeconds(now),
    expiresAt: toIsoUtcSeconds(expiresAt),
    lastUsedAt: null,
    createdByDisplayName,
    creatorIsFormerCoHost: false,
  };
}

export async function listApiTokens(params: {
  limit: number;
  offset: number;
  status: z.infer<typeof tokenStatusFilter>;
}) {
  const now = new Date();
  const { API_TOKEN_GENERATION: generation, COHOST_ALLOWLIST: allowlist } = getEnv();
  // A stale generation counts as revoked before startup reconciliation has recorded it.
  const current = and(isNull(apiTokens.revokedAt), eq(apiTokens.deploymentGen, generation));
  const filters: Record<typeof params.status, SQL | undefined> = {
    active: and(current, gt(apiTokens.expiresAt, now)),
    expired: and(current, lte(apiTokens.expiresAt, now)),
    revoked: or(isNotNull(apiTokens.revokedAt), ne(apiTokens.deploymentGen, generation)),
    all: undefined,
  };
  const where = filters[params.status];

  // An explicit column list: token_hash is never read.
  const rows = await getDb()
    .select({
      id: apiTokens.id,
      label: apiTokens.label,
      tokenPrefix: apiTokens.tokenPrefix,
      scope: apiTokens.scope,
      deploymentGen: apiTokens.deploymentGen,
      createdAt: apiTokens.createdAt,
      expiresAt: apiTokens.expiresAt,
      lastUsedAt: apiTokens.lastUsedAt,
      revokedAt: apiTokens.revokedAt,
      revokedReason: apiTokens.revokedReason,
      createdByUserId: apiTokens.createdByUserId,
      createdByDisplayName: apiTokens.createdByDisplayName,
      // Server-only: it decides creatorIsFormerCoHost and is never serialized.
      creatorVerifiedEmail: userProfiles.verifiedEmail,
    })
    .from(apiTokens)
    .leftJoin(userProfiles, eq(apiTokens.createdByUserId, userProfiles.id))
    .where(where)
    .orderBy(desc(apiTokens.createdAt), desc(apiTokens.id))
    .limit(params.limit)
    .offset(params.offset);
  const [total] = await getDb().select({ value: count() }).from(apiTokens).where(where);

  const items = rows.map((row) => ({
    id: row.id,
    label: row.label,
    tokenPrefix: row.tokenPrefix,
    maskedToken: `hb_tok_${row.tokenPrefix}\u2026`,
    scope: row.scope as ApiTokenScope,
    status:
      row.revokedAt !== null || row.deploymentGen !== generation
        ? "revoked"
        : now >= row.expiresAt
          ? "expired"
          : "active",
    createdAt: toIsoUtcSeconds(row.createdAt),
    expiresAt: toIsoUtcSeconds(row.expiresAt),
    lastUsedAt: iso(row.lastUsedAt),
    revokedAt: iso(row.revokedAt),
    revokedReason: row.revokedReason,
    createdByDisplayName: row.createdByDisplayName,
    creatorIsFormerCoHost:
      row.createdByUserId === null || row.creatorVerifiedEmail === null || !allowlist.has(row.creatorVerifiedEmail),
  }));
  return buildPaginatedResponse(items, total!.value, params);
}

export async function revokeApiToken(id: string) {
  if (!UUID_V7.test(id)) throw badRequest("The token id is malformed.", { reason: "invalid_id" });
  // Conditional update: of two concurrent revocations only one reports alreadyRevoked: false.
  const [revoked] = await getDb()
    .update(apiTokens)
    .set({ revokedAt: new Date(), revokedReason: "individual" })
    .where(and(eq(apiTokens.id, id), isNull(apiTokens.revokedAt)))
    .returning({ revokedAt: apiTokens.revokedAt });
  const [row] = revoked
    ? [revoked]
    : await getDb().select({ revokedAt: apiTokens.revokedAt }).from(apiTokens).where(eq(apiTokens.id, id));
  if (!row) throw notFound();
  return {
    id: id.toLowerCase(),
    status: "revoked",
    alreadyRevoked: !revoked,
    revokedAt: toIsoUtcSeconds(row.revokedAt!),
  };
}

export async function revokeAllApiTokens() {
  const now = new Date();
  const rows = await getDb()
    .update(apiTokens)
    .set({ revokedAt: now, revokedReason: "revoke_all" })
    .where(isNull(apiTokens.revokedAt))
    .returning({ id: apiTokens.id });
  return { revokedCount: rows.length, revokedAt: toIsoUtcSeconds(now) };
}

export async function purgeGuestUserProfile(userId: string, confirm: string | null) {
  if (!UUID_V7.test(userId)) throw badRequest("The user id is malformed.", { reason: "invalid_id" });
  if (confirm !== "true") {
    throw conflict("CONFIRMATION_REQUIRED", "Purging a user profile must be confirmed.", {
      requiredField: "confirm",
      impact: "permanently_purges_guest_profile_sessions_and_avatar",
    });
  }
  const result = await guardedTransaction(async (tx) => {
    // The row lock holds off Review inserts (their foreign key check) until the purge settles.
    const [profile] = await tx
      .select({
        id: userProfiles.id,
        verifiedEmail: userProfiles.verifiedEmail,
        avatarHash16: userProfiles.avatarHash16,
      })
      .from(userProfiles)
      .where(eq(userProfiles.id, userId))
      .for("update");
    if (!profile) throw notFound();

    const isActiveCoHost = profile.verifiedEmail !== null && getEnv().COHOST_ALLOWLIST.has(profile.verifiedEmail);
    const { remainingReviews, retainedHides } = await getUserReviewAndHideCounts(tx, profile.id);
    if (isActiveCoHost || remainingReviews > 0 || retainedHides > 0) {
      throw conflict("REFERENCE_CONFLICT", "This user profile cannot be purged yet.", {
        isActiveCoHost,
        remainingReviews,
        retainedHides,
      });
    }

    const sessions = await tx
      .delete(userSessions)
      .where(eq(userSessions.userProfileId, profile.id))
      .returning({ id: userSessions.id });
    await tx.delete(userProfiles).where(eq(userProfiles.id, profile.id));
    const avatarCleanupEnqueued = profile.avatarHash16 !== null;
    if (avatarCleanupEnqueued) {
      await enqueueMediaDeletions(tx, [`avatars/${profile.id}/${profile.avatarHash16}.webp`]);
    }
    return { id: profile.id, purged: true, sessionsRevoked: sessions.length, avatarCleanupEnqueued };
  });
  // Only after commit, so the drain never sees a row that could still roll back.
  if (result.avatarCleanupEnqueued) triggerOutboxDrain();
  return result;
}
