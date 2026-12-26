// CTR-002 in-process services consumed by CMP-003, CMP-004 and CMP-005.
import { asc, eq, inArray } from "drizzle-orm";

import { getDb, type DbExecutor } from "@/db";
import { guestAccessPolicy, userProfiles } from "@/db/schema/access";
import { getEnv } from "@/env";
import { forbidden } from "@/lib/http/errors";
import { toIsoUtcSeconds } from "@/lib/http/headers";
import { computeRollingQrBucket, signRollingQrToken } from "./crypto";
import { failClosed } from "./rate-limit";
import type { AuthContext } from "./types";

export interface MintedRollingQrToken {
  token: string;
  redeemUrl: string;
  bucketId: number;
  issuedAt: string;
  expiresAt: string;
}

export interface MintedRollingQrDeck {
  accessEpoch: number;
  bucketId: number;
  issuedAt: string;
  expiresAt: string;
  serverTime: string;
  standby: MintedRollingQrToken;
  byCocktailId: Map<string, MintedRollingQrToken>;
}

function requireDisplaySessionId(authContext: AuthContext): string {
  if (authContext.principalType !== "DISPLAY_SESSION" || !authContext.displaySessionId) {
    throw forbidden("PROMOTION_DISPLAY_REQUIRED");
  }
  return authContext.displaySessionId;
}

/** Read on every mint, never cached: rotating the House Code must take effect at once. */
async function readAccessEpoch(txOrDb: DbExecutor, requestId: string): Promise<number> {
  const [row] = await txOrDb
    .select({ accessEpoch: guestAccessPolicy.accessEpoch })
    .from(guestAccessPolicy)
    .where(eq(guestAccessPolicy.id, 1));
  if (!row) throw failClosed("GUEST_ACCESS_POLICY_MISSING", requestId);
  return row.accessEpoch;
}

/** Binds one epoch, display and bucket, so every token of a deck expires together. */
function rollingQrMinter(accessEpoch: number, displaySessionId: string, nowUnix: number) {
  const { bucketId, iat, exp } = computeRollingQrBucket(nowUnix);
  const issuedAt = toIsoUtcSeconds(iat);
  const expiresAt = toIsoUtcSeconds(exp);
  const origin = getEnv().APP_ORIGIN;
  const mint = (cid: string | null): MintedRollingQrToken => {
    const token = signRollingQrToken({ v: 1, ep: accessEpoch, dsid: displaySessionId, iat, exp, cid });
    return { token, redeemUrl: `${origin}/enter/qr?t=${token}`, bucketId, issuedAt, expiresAt };
  };
  return { bucketId, issuedAt, expiresAt, mint };
}

export async function mintRollingQrToken(
  txOrDb: DbExecutor,
  authContext: AuthContext,
  cocktailId: string | null,
  nowUnix = Math.floor(Date.now() / 1000),
): Promise<MintedRollingQrToken> {
  const displaySessionId = requireDisplaySessionId(authContext);
  const accessEpoch = await readAccessEpoch(txOrDb, authContext.requestId);
  return rollingQrMinter(accessEpoch, displaySessionId, nowUnix).mint(cocktailId);
}

export async function mintRollingQrTokensForDeck(
  txOrDb: DbExecutor,
  authContext: AuthContext,
  cocktailIds: readonly string[],
  nowUnix = Math.floor(Date.now() / 1000),
): Promise<MintedRollingQrDeck> {
  const displaySessionId = requireDisplaySessionId(authContext);
  const accessEpoch = await readAccessEpoch(txOrDb, authContext.requestId);
  const { bucketId, issuedAt, expiresAt, mint } = rollingQrMinter(accessEpoch, displaySessionId, nowUnix);
  return {
    accessEpoch,
    bucketId,
    issuedAt,
    expiresAt,
    serverTime: toIsoUtcSeconds(nowUnix),
    standby: mint(null),
    byCocktailId: new Map(cocktailIds.map((id) => [id, mint(id)])),
  };
}

export interface UserProfilePublic {
  id: string;
  googleSub: string;
  displayName: string;
  avatarHash16: string | null;
  createdAt: string;
  updatedAt: string;
}

// An explicit column list: verified_email must never be selected here.
const PUBLIC_COLUMNS = {
  id: userProfiles.id,
  googleSub: userProfiles.googleSub,
  displayName: userProfiles.displayName,
  avatarHash16: userProfiles.avatarHash16,
  createdAt: userProfiles.createdAt,
  updatedAt: userProfiles.updatedAt,
};

type PublicRow = Omit<UserProfilePublic, "createdAt" | "updatedAt"> & { createdAt: Date; updatedAt: Date };

const toPublic = (row: PublicRow): UserProfilePublic => ({
  ...row,
  createdAt: toIsoUtcSeconds(row.createdAt),
  updatedAt: toIsoUtcSeconds(row.updatedAt),
});

// PostgreSQL rejects a malformed uuid with an error; to these lookups it is just an unknown id.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function getUserProfilePublic(
  userId: string,
  txOrDb: DbExecutor = getDb(),
): Promise<UserProfilePublic | null> {
  if (!UUID.test(userId)) return null;
  const [row] = await txOrDb.select(PUBLIC_COLUMNS).from(userProfiles).where(eq(userProfiles.id, userId));
  return row ? toPublic(row) : null;
}

export async function getUserProfilesPublic(
  userIds: string[],
  txOrDb?: DbExecutor,
): Promise<Map<string, UserProfilePublic>> {
  const ids = [...new Set(userIds)].filter((id) => UUID.test(id));
  if (ids.length === 0) return new Map();
  const rows = await (txOrDb ?? getDb()).select(PUBLIC_COLUMNS).from(userProfiles).where(inArray(userProfiles.id, ids));
  return new Map(rows.map((row) => [row.id, toPublic(row)]));
}

export async function getUserProfilesForExport(txOrDb: DbExecutor = getDb()): Promise<UserProfilePublic[]> {
  const rows = await txOrDb.select(PUBLIC_COLUMNS).from(userProfiles).orderBy(asc(userProfiles.id));
  return rows.map(toPublic);
}

/** Checked against the live allowlist. The email never leaves this function. */
export async function isAllowlistedCoHost(userId: string, txOrDb: DbExecutor = getDb()): Promise<boolean> {
  if (!UUID.test(userId)) return false;
  const [row] = await txOrDb
    .select({ verifiedEmail: userProfiles.verifiedEmail })
    .from(userProfiles)
    .where(eq(userProfiles.id, userId));
  return row?.verifiedEmail != null && getEnv().COHOST_ALLOWLIST.has(row.verifiedEmail);
}
