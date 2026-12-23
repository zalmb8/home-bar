import { sql } from "drizzle-orm";
import { check, index, integer, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";

// Blobs waiting to be deleted from the media store. Operational state only: this table is
// strictly excluded from all portable backups (CTR-007).
export const mediaDeletionOutbox = pgTable(
  "media_deletion_outbox",
  {
    // UUIDv7 supplied by the caller (ADR-004).
    id: uuid("id").primaryKey(),
    objectKey: text("object_key").notNull().unique(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    attempts: integer("attempts").notNull().default(0),
    // Sanitized diagnostic: at most 1000 characters and never credentials.
    lastError: text("last_error"),
    nextRetryAt: timestamp("next_retry_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    check("media_deletion_outbox_attempts_check", sql`${table.attempts} >= 0`),
    index("idx_media_deletion_outbox_next_retry_at").on(table.nextRetryAt.asc(), table.createdAt.asc()),
  ],
);

export type MediaDeletionOutboxRow = typeof mediaDeletionOutbox.$inferSelect;
export type NewMediaDeletionOutboxRow = typeof mediaDeletionOutbox.$inferInsert;
