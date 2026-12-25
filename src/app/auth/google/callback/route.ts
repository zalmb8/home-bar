// CTR-001 callback: verify, upsert the profile, copy the avatar outside any transaction, then commit
// the avatar swap and the session together.
import { and, eq, isNull } from "drizzle-orm";
import { v7 as uuidv7 } from "uuid";

import type { DbTransaction } from "@/db";
import { userProfiles, userSessions } from "@/db/schema/access";
import { getEnv } from "@/env";
import {
  COOKIE_IDENTITY,
  COOKIE_IDENTITY_TTL_SECONDS,
  COOKIE_OIDC_TX,
  parseCookies,
  serializeClearCookie,
  serializeSetCookie,
} from "@/lib/http/cookies";
import { getRequestId } from "@/lib/http/errors";
import { buildEntryRedirectHeaders } from "@/lib/http/headers";
import { generateOpaqueToken, sha256Bytes, timingSafeEqualString, verifyOidcTxToken } from "@/modules/access/crypto";
import { guardedTransaction } from "@/modules/access/idempotency";
import {
  failureLocation,
  hasActiveGuestPass,
  OidcError,
  redeemAuthorizationCode,
  sanitizeReturnTo,
  type VerifiedIdentity,
} from "@/modules/access/oidc";
import { logDbWarning, refuseOidcRequest } from "@/modules/access/rate-limit";
import { ingestGoogleAvatar } from "@/modules/media/avatar-ingest";
import { checkStoredAvatar, enqueueMediaDeletions, triggerOutboxDrain } from "@/modules/media/outbox";

/** PostgreSQL `query_canceled`, raised when `statement_timeout` ends a lock wait. */
function isStatementTimeout(error: unknown): boolean {
  const failure = error as { code?: unknown; cause?: { code?: unknown } } | null | undefined;
  return failure?.code === "57014" || failure?.cause?.code === "57014";
}

/** Step A. Gives the avatar copy a stable user ID. `avatar_hash16` is not written here. */
async function upsertProfile(identity: VerifiedIdentity) {
  const { googleSub, displayName, verifiedEmail } = identity;
  const run = () =>
    guardedTransaction(async (tx) => {
      const now = new Date();
      const [row] = await tx
        .insert(userProfiles)
        .values({ id: uuidv7(), googleSub, displayName, verifiedEmail, createdAt: now, updatedAt: now })
        .onConflictDoUpdate({ target: userProfiles.googleSub, set: { displayName, verifiedEmail, updatedAt: now } })
        .returning({ id: userProfiles.id, avatarHash16: userProfiles.avatarHash16 });
      return row!;
    });
  try {
    return await run();
  } catch (error) {
    // An avatar delete can hold the row for up to 5s, longer than one statement may wait.
    if (!isStatementTimeout(error)) throw error;
    return run();
  }
}

/** Returns true when a superseded avatar was queued for deletion. */
async function swapAvatar(tx: DbTransaction, userId: string, hash: string, requestId: string): Promise<boolean> {
  const [locked] = await tx
    .select({ avatarHash16: userProfiles.avatarHash16 })
    .from(userProfiles)
    .where(eq(userProfiles.id, userId))
    .for("update");
  // The upload ran without a lock, so a delete of the same key may have landed after it. Keeping
  // the previous hash makes the next sign-in upload again.
  const check = await checkStoredAvatar(userId, hash, { requestId });
  if (check !== "stored") {
    const reason = check === "missing" ? "upload_not_found" : "upload_check_failed";
    console.warn(JSON.stringify({ event: "oidc_avatar_swap_skipped", reason, requestId }));
    return false;
  }
  await tx.update(userProfiles).set({ avatarHash16: hash, updatedAt: new Date() }).where(eq(userProfiles.id, userId));
  const old = locked?.avatarHash16;
  if (!old || old === hash) return false;
  await enqueueMediaDeletions(tx, [`avatars/${userId}/${old}.webp`]);
  return true;
}

/**
 * Step C. `newHash` is null unless the stored avatar should change. `priorToken` is the identity cookie
 * this browser presented: its session is replaced, whoever it belongs to. Other devices keep theirs.
 */
async function commitSession(
  userId: string,
  newHash: string | null,
  priorToken: string | undefined,
  requestId: string,
) {
  const rawToken = generateOpaqueToken();
  const enqueued = await guardedTransaction(async (tx) => {
    let queued = false;
    if (newHash !== null) {
      try {
        // A savepoint, so a lock timeout leaves the outer transaction usable.
        queued = await tx.transaction((savepoint) => swapAvatar(savepoint, userId, newHash, requestId));
      } catch (error) {
        if (!isStatementTimeout(error)) throw error;
        logDbWarning("oidc_avatar_swap_skipped", error, requestId);
      }
    }
    const now = new Date();
    await tx.insert(userSessions).values({
      id: uuidv7(),
      userProfileId: userId,
      tokenHash: sha256Bytes(rawToken),
      deploymentGen: getEnv().COHOST_SESSION_GENERATION,
      createdAt: now,
      expiresAt: new Date(now.getTime() + COOKIE_IDENTITY_TTL_SECONDS * 1000),
      lastSeenAt: now,
    });
    // After the insert, which locks the profile row first: the same order a profile purge takes.
    if (priorToken) {
      await tx
        .update(userSessions)
        .set({ revokedAt: now })
        .where(and(eq(userSessions.tokenHash, sha256Bytes(priorToken)), isNull(userSessions.revokedAt)));
    }
    return queued;
  });
  return { rawToken, enqueued };
}

async function signIn(identity: VerifiedIdentity, priorToken: string | undefined, requestId: string): Promise<string> {
  const { id: userId, avatarHash16: existingAvatarHash16 } = await upsertProfile(identity);

  // Step B: no transaction or lock is held during the avatar's network and storage work.
  let ingested: string | null = null;
  if (identity.pictureUrl) {
    try {
      ({ avatarHash16: ingested } = await ingestGoogleAvatar(userId, identity.pictureUrl, {
        existingAvatarHash16,
        requestId,
      }));
    } catch (error) {
      logDbWarning("oidc_avatar_ingest_failed", error, requestId);
    }
  }
  // null means "keep what is stored". An unchanged hash was not re-uploaded, so it is not written
  // back over whatever a concurrent sign-in may have committed since.
  const newHash = ingested !== null && ingested !== existingAvatarHash16 ? ingested : null;

  const { rawToken, enqueued } = await commitSession(userId, newHash, priorToken, requestId);
  if (enqueued) triggerOutboxDrain();
  return rawToken;
}

export async function GET(request: Request): Promise<Response> {
  const requestId = getRequestId(request);
  const refusal = refuseOidcRequest("oidc_callback", request, requestId);
  // The transaction cookie and the code are left unspent, so the same URL works after the wait.
  if (refusal) return refusal;
  const env = getEnv();
  const headers = buildEntryRedirectHeaders(requestId);
  headers.append("Set-Cookie", serializeClearCookie(COOKIE_OIDC_TX, env));
  const redirect = (location: string) => {
    headers.set("Location", location);
    return new Response(null, { status: 303, headers });
  };

  const query = new URL(request.url).searchParams;
  const cookieHeader = request.headers.get("cookie");
  const cookies = parseCookies(cookieHeader);
  const token = cookies.get(COOKIE_OIDC_TX);
  const transaction = token === undefined ? undefined : verifyOidcTxToken(token);
  // An expired transaction is still authentic, so its destination is usable for the retry.
  const returnTo = sanitizeReturnTo(transaction?.payload?.returnTo);

  try {
    const providerError = query.get("error");
    if (providerError === "access_denied") throw new OidcError("cancelled", "access_denied");
    if (!transaction?.valid) throw new OidcError("expired", "transaction_invalid");
    const { state, nonce, codeVerifier } = transaction.payload;
    if (!timingSafeEqualString(query.get("state") ?? "", state)) throw new OidcError("expired", "state_mismatch");
    if (providerError !== null) throw new OidcError("failed", "provider_error");
    const code = query.get("code");
    if (!code) throw new OidcError("expired", "code_missing");

    const identity = await redeemAuthorizationCode({ code, codeVerifier, nonce });
    const sessionToken = await signIn(identity, cookies.get(COOKIE_IDENTITY), requestId);
    headers.append(
      "Set-Cookie",
      serializeSetCookie(COOKIE_IDENTITY, sessionToken, COOKIE_IDENTITY_TTL_SECONDS, env),
    );
    const isCoHost = identity.verifiedEmail !== null && env.COHOST_ALLOWLIST.has(identity.verifiedEmail);
    return redirect(isCoHost || (await hasActiveGuestPass(cookieHeader, requestId)) ? returnTo : "/gate?signedIn=1");
  } catch (error) {
    if (error instanceof OidcError) {
      // invalid_client means the deployment credentials are wrong, which an operator must fix.
      const level = error.reason === "invalid_client" ? "error" : "warn";
      console[level](JSON.stringify({ event: "oidc_sign_in_failed", reason: error.reason, requestId }));
    } else {
      logDbWarning("oidc_sign_in_unavailable", error, requestId);
    }
    const notice = error instanceof OidcError ? error.notice : "unavailable";
    return redirect(await failureLocation(request, returnTo, notice));
  }
}
