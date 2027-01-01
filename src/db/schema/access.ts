import { sql, type AnyColumn } from "drizzle-orm";
import {
  bigint,
  char,
  check,
  customType,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uuid,
  varchar,
} from "drizzle-orm/pg-core";

// DOM-001 and DOM-002 tables, owned by CMP-001. Entity ids are UUIDv7 supplied by the caller (ADR-004).

/** PostgreSQL bytea. The pg driver reads and writes it as a Buffer. */
export const bytea = customType<{ data: Buffer; driverData: Buffer }>({
  dataType: () => "bytea",
});

const timestamptz = (name: string) => timestamp(name, { withTimezone: true });

// Lengths are inlined with sql.raw: DDL cannot take bind parameters.
const octets = (column: AnyColumn, length: number) => sql`octet_length(${column}) = ${sql.raw(String(length))}`;

export const userProfiles = pgTable(
  "user_profiles",
  {
    id: uuid("id").primaryKey(),
    googleSub: varchar("google_sub", { length: 255 }).notNull().unique(),
    displayName: varchar("display_name", { length: 120 }).notNull(),
    // Strictly server-only: public and export helpers never select it.
    verifiedEmail: varchar("verified_email", { length: 320 }),
    avatarHash16: char("avatar_hash16", { length: 16 }),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
    updatedAt: timestamptz("updated_at").notNull().defaultNow(),
  },
  (table) => [
    check(
      "user_profiles_avatar_hash16_check",
      sql`${table.avatarHash16} IS NULL OR ${table.avatarHash16} ~ '^[0-9a-f]{16}$'`,
    ),
  ],
);

export const userSessions = pgTable(
  "user_sessions",
  {
    id: uuid("id").primaryKey(),
    userProfileId: uuid("user_profile_id")
      .notNull()
      .references(() => userProfiles.id, { onDelete: "cascade" }),
    tokenHash: bytea("token_hash").notNull().unique(),
    deploymentGen: varchar("deployment_gen", { length: 64 }).notNull(),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
    expiresAt: timestamptz("expires_at").notNull(),
    lastSeenAt: timestamptz("last_seen_at").notNull().defaultNow(),
    revokedAt: timestamptz("revoked_at"),
  },
  (table) => [
    check("user_sessions_token_hash_check", octets(table.tokenHash, 32)),
    index("idx_user_sessions_user_profile_id").on(table.userProfileId),
    index("idx_user_sessions_active_gen")
      .on(table.deploymentGen)
      .where(sql`${table.revokedAt} IS NULL`),
  ],
);

export const guestAccessPolicy = pgTable(
  "guest_access_policy",
  {
    // Singleton row.
    id: integer("id").primaryKey(),
    accessEpoch: bigint("access_epoch", { mode: "number" }).notNull(),
    houseCodeHash: text("house_code_hash").notNull(),
    houseCodeCiphertext: bytea("house_code_ciphertext").notNull(),
    houseCodeNonce: bytea("house_code_nonce").notNull(),
    rotatedAt: timestamptz("rotated_at").notNull().defaultNow(),
    rotatedByActorType: varchar("rotated_by_actor_type", { length: 32 }).notNull(),
    rotatedByActorId: uuid("rotated_by_actor_id"),
    rotatedByLabel: varchar("rotated_by_label", { length: 80 }).notNull(),
  },
  (table) => [
    check("guest_access_policy_id_check", sql`${table.id} = 1`),
    check("guest_access_policy_access_epoch_check", sql`${table.accessEpoch} >= 1`),
    check("guest_access_policy_house_code_nonce_check", octets(table.houseCodeNonce, 12)),
    check(
      "guest_access_policy_rotated_by_actor_type_check",
      sql`${table.rotatedByActorType} IN ('cohost_browser', 'api_token', 'bootstrap')`,
    ),
  ],
);

export const promotionDisplaySessions = pgTable(
  "promotion_display_sessions",
  {
    id: uuid("id").primaryKey(),
    tokenHash: bytea("token_hash").notNull().unique(),
    label: varchar("label", { length: 80 }),
    pairedByActorType: varchar("paired_by_actor_type", { length: 32 }).notNull(),
    pairedByActorId: uuid("paired_by_actor_id"),
    pairedByLabel: varchar("paired_by_label", { length: 80 }).notNull(),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
    // NULL until the first check-in (DOM-002), so it has no default.
    lastCheckInAt: timestamptz("last_check_in_at"),
    revokedAt: timestamptz("revoked_at"),
    revokedReason: varchar("revoked_reason", { length: 32 }),
  },
  (table) => [
    check("promotion_display_sessions_token_hash_check", octets(table.tokenHash, 32)),
    check(
      "promotion_display_sessions_paired_by_actor_type_check",
      sql`${table.pairedByActorType} IN ('cohost_browser', 'api_token')`,
    ),
    check(
      "promotion_display_sessions_revoked_reason_check",
      sql`${table.revokedReason} IS NULL OR ${table.revokedReason} IN ('individual', 'revoke_all')`,
    ),
    index("idx_promotion_display_sessions_sort").on(table.createdAt.desc().nullsFirst(), table.id.desc().nullsFirst()),
    index("idx_promotion_display_sessions_unrevoked")
      .on(table.createdAt.desc().nullsFirst(), table.id.desc().nullsFirst())
      .where(sql`${table.revokedAt} IS NULL`),
  ],
);

// A printed guest code (#396). Its token is derived from the row, so no token or hash is stored.
export const printedGuestCodes = pgTable(
  "printed_guest_codes",
  {
    id: uuid("id").primaryKey(),
    label: varchar("label", { length: 80 }).notNull(),
    accessEpoch: bigint("access_epoch", { mode: "number" }).notNull(),
    // SET NULL keeps the code's history when a profile is purged.
    createdByUserId: uuid("created_by_user_id").references(() => userProfiles.id, { onDelete: "set null" }),
    createdByLabel: varchar("created_by_label", { length: 80 }).notNull(),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
    lastScannedAt: timestamptz("last_scanned_at"),
    revokedAt: timestamptz("revoked_at"),
  },
  (table) => [
    check("printed_guest_codes_label_check", sql`char_length(${table.label}) BETWEEN 1 AND 80`),
    check("printed_guest_codes_access_epoch_check", sql`${table.accessEpoch} >= 1`),
    index("idx_printed_guest_codes_sort").on(table.createdAt.desc().nullsFirst(), table.id.desc().nullsFirst()),
    index("idx_printed_guest_codes_unrevoked")
      .on(table.createdAt.desc().nullsFirst(), table.id.desc().nullsFirst())
      .where(sql`${table.revokedAt} IS NULL`),
  ],
);

export const displayPairingCodes = pgTable(
  "display_pairing_codes",
  {
    id: uuid("id").primaryKey(),
    codeHash: bytea("code_hash").notNull().unique(),
    pollSecretHash: bytea("poll_secret_hash").notNull().unique(),
    status: varchar("status", { length: 16 }).notNull(),
    displaySessionId: uuid("display_session_id").references(() => promotionDisplaySessions.id, {
      onDelete: "set null",
    }),
    handoffCiphertext: bytea("handoff_ciphertext"),
    handoffNonce: bytea("handoff_nonce"),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
    expiresAt: timestamptz("expires_at").notNull(),
    approvedAt: timestamptz("approved_at"),
    claimedAt: timestamptz("claimed_at"),
  },
  (table) => [
    check("display_pairing_codes_code_hash_check", octets(table.codeHash, 32)),
    check("display_pairing_codes_poll_secret_hash_check", octets(table.pollSecretHash, 32)),
    check(
      "display_pairing_codes_status_check",
      sql`${table.status} IN ('pending', 'approved', 'claimed', 'expired')`,
    ),
    check(
      "display_pairing_codes_handoff_nonce_check",
      sql`${table.handoffNonce} IS NULL OR ${octets(table.handoffNonce, 12)}`,
    ),
    // The sealed display token exists only between approval and claim, always with its nonce.
    check(
      "display_pairing_codes_handoff_state_check",
      sql`(${table.handoffCiphertext} IS NULL) = (${table.handoffNonce} IS NULL) AND (${table.status} = 'approved' OR ${table.handoffNonce} IS NULL)`,
    ),
    index("idx_display_pairing_codes_status_expires").on(table.status, table.expiresAt),
  ],
);

export const apiTokens = pgTable(
  "api_tokens",
  {
    id: uuid("id").primaryKey(),
    tokenPrefix: char("token_prefix", { length: 8 }).notNull(),
    tokenHash: bytea("token_hash").notNull().unique(),
    label: varchar("label", { length: 80 }).notNull(),
    scope: varchar("scope", { length: 16 }).notNull(),
    deploymentGen: varchar("deployment_gen", { length: 64 }).notNull(),
    // SET NULL keeps token audit history when a profile is purged.
    createdByUserId: uuid("created_by_user_id").references(() => userProfiles.id, { onDelete: "set null" }),
    createdByDisplayName: varchar("created_by_display_name", { length: 120 }).notNull(),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
    expiresAt: timestamptz("expires_at").notNull(),
    lastUsedAt: timestamptz("last_used_at"),
    revokedAt: timestamptz("revoked_at"),
    revokedReason: varchar("revoked_reason", { length: 32 }),
  },
  (table) => [
    check("api_tokens_token_hash_check", octets(table.tokenHash, 32)),
    check("api_tokens_scope_check", sql`${table.scope} IN ('read', 'write', 'admin')`),
    check(
      "api_tokens_revoked_reason_check",
      sql`${table.revokedReason} IS NULL OR ${table.revokedReason} IN ('individual', 'revoke_all', 'deployment_kill_switch', 'cli_revoke_all')`,
    ),
    index("idx_api_tokens_sort").on(table.createdAt.desc().nullsFirst(), table.id.desc().nullsFirst()),
    index("idx_api_tokens_creator").on(table.createdByUserId),
    index("idx_api_tokens_unrevoked_gen")
      .on(table.deploymentGen)
      .where(sql`${table.revokedAt} IS NULL`),
  ],
);

export const rateLimitBuckets = pgTable(
  "rate_limit_buckets",
  {
    bucketKey: varchar("bucket_key", { length: 160 }).primaryKey(),
    count: integer("count").notNull(),
    windowStart: timestamptz("window_start").notNull(),
    blockedUntil: timestamptz("blocked_until"),
  },
  (table) => [
    check("rate_limit_buckets_count_check", sql`${table.count} >= 0`),
    index("idx_rate_limit_buckets_window_start").on(table.windowStart),
  ],
);

export const idempotencyKeys = pgTable(
  "idempotency_keys",
  {
    actorKey: varchar("actor_key", { length: 128 }).notNull(),
    idempotencyKey: varchar("idempotency_key", { length: 128 }).notNull(),
    method: varchar("method", { length: 16 }).notNull(),
    path: varchar("path", { length: 255 }).notNull(),
    requestSha256: bytea("request_sha256").notNull(),
    statusCode: integer("status_code").notNull(),
    responseBody: jsonb("response_body").notNull(),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
    expiresAt: timestamptz("expires_at").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.actorKey, table.idempotencyKey] }),
    check("idempotency_keys_request_sha256_check", octets(table.requestSha256, 32)),
    index("idx_idempotency_keys_expires_at").on(table.expiresAt),
  ],
);

export type UserProfileRow = typeof userProfiles.$inferSelect;
export type NewUserProfileRow = typeof userProfiles.$inferInsert;
export type UserSessionRow = typeof userSessions.$inferSelect;
export type NewUserSessionRow = typeof userSessions.$inferInsert;
export type GuestAccessPolicyRow = typeof guestAccessPolicy.$inferSelect;
export type NewGuestAccessPolicyRow = typeof guestAccessPolicy.$inferInsert;
export type PromotionDisplaySessionRow = typeof promotionDisplaySessions.$inferSelect;
export type NewPromotionDisplaySessionRow = typeof promotionDisplaySessions.$inferInsert;
export type PrintedGuestCodeRow = typeof printedGuestCodes.$inferSelect;
export type NewPrintedGuestCodeRow = typeof printedGuestCodes.$inferInsert;
export type DisplayPairingCodeRow = typeof displayPairingCodes.$inferSelect;
export type NewDisplayPairingCodeRow = typeof displayPairingCodes.$inferInsert;
export type ApiTokenRow = typeof apiTokens.$inferSelect;
export type NewApiTokenRow = typeof apiTokens.$inferInsert;
export type RateLimitBucketRow = typeof rateLimitBuckets.$inferSelect;
export type NewRateLimitBucketRow = typeof rateLimitBuckets.$inferInsert;
export type IdempotencyKeyRow = typeof idempotencyKeys.$inferSelect;
export type NewIdempotencyKeyRow = typeof idempotencyKeys.$inferInsert;
