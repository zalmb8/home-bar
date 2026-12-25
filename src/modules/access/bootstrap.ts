// Startup and post-restore routines. Log lines carry counts and epochs only, never secret material.
import { and, eq, isNull, ne } from "drizzle-orm";

import type { DbExecutor } from "@/db";
import { apiTokens, guestAccessPolicy } from "@/db/schema/access";
import { encryptHouseCode, generateUnambiguousCode, hashHouseCode } from "./crypto";

/**
 * Seeds the singleton policy row. An existing row is left exactly as it is.
 *
 * The epoch starts at `now` in milliseconds: a raw restore drops this row, and a fixed seed would
 * revive revoked guest tokens that the unchanged signing secret still verifies.
 */
export async function bootstrapGuestAccessPolicy(
  db: DbExecutor,
  now = new Date(),
): Promise<{ bootstrapped: boolean; accessEpoch: number }> {
  const code = generateUnambiguousCode();
  const { ciphertext, nonce } = encryptHouseCode(code);
  const [inserted] = await db
    .insert(guestAccessPolicy)
    .values({
      id: 1,
      accessEpoch: Math.max(1, now.getTime()),
      houseCodeHash: await hashHouseCode(code),
      houseCodeCiphertext: ciphertext,
      houseCodeNonce: nonce,
      rotatedAt: now,
      rotatedByActorType: "bootstrap",
      rotatedByActorId: null,
      rotatedByLabel: "System Bootstrap",
    })
    .onConflictDoNothing({ target: guestAccessPolicy.id })
    .returning({ accessEpoch: guestAccessPolicy.accessEpoch });

  if (inserted) {
    console.log(JSON.stringify({ event: "guest_access_policy_bootstrapped", accessEpoch: inserted.accessEpoch }));
    return { bootstrapped: true, accessEpoch: inserted.accessEpoch };
  }
  const [existing] = await db
    .select({ accessEpoch: guestAccessPolicy.accessEpoch })
    .from(guestAccessPolicy)
    .where(eq(guestAccessPolicy.id, 1));
  if (!existing) throw new Error("guest_access_policy row is missing after a conflicting insert");
  return { bootstrapped: false, accessEpoch: existing.accessEpoch };
}

/** The API_TOKEN_GENERATION kill switch: revokes every unrevoked token of any other generation. */
export async function reconcileApiTokenGeneration(
  db: DbExecutor,
  currentGeneration: string,
  now = new Date(),
): Promise<{ revokedCount: number }> {
  const revoked = await db
    .update(apiTokens)
    .set({ revokedAt: now, revokedReason: "deployment_kill_switch" })
    .where(and(isNull(apiTokens.revokedAt), ne(apiTokens.deploymentGen, currentGeneration)))
    .returning({ id: apiTokens.id });
  console.log(JSON.stringify({ event: "api_token_generation_reconciled", revokedCount: revoked.length }));
  return { revokedCount: revoked.length };
}
