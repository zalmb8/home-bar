// A Guest's unsaved Review, kept for one tab across a re-sign-in (#238). The `hb_draft:` prefix is what
// lets sign-out sweep it.
import {
  clearDraft,
  DRAFT_PREFIX,
  listDraftKeys,
  readDraft,
  readDraftMeta,
  writeDraft,
  type DraftMeta,
} from "@/components/catalog/admin/draft-storage";

import { normalizeText, RATINGS } from "./text";

export type ReviewDraft = { rating: number | null; comment: string };

const REVIEW_PREFIX = `${DRAFT_PREFIX}review:`;

export const reviewDraftKey = (cocktailId: string) => `${REVIEW_PREFIX}${cocktailId}`;

/** A draft another account wrote in this tab, or one with no recorded author, is deleted on sight (#263). */
function scrubUnowned(key: string, authorId: string): boolean {
  if (authorId && readDraftMeta(key).authorId === authorId) return false;
  clearDraft(key);
  return true;
}

/** Deletes every review draft that `authorId` did not write. */
export function sweepForeignReviewDrafts(authorId: string): void {
  listDraftKeys()
    .filter((key) => key.startsWith(REVIEW_PREFIX))
    .forEach((key) => scrubUnowned(key, authorId));
}

/** Storage is untrusted: anything but a well-formed draft reads as none. */
export function readReviewDraft(key: string, authorId: string): ReviewDraft | null {
  if (scrubUnowned(key, authorId)) return null;
  const { rating, comment } = readDraft<ReviewDraft>(key) ?? {};
  const rated = rating === null || (RATINGS as readonly unknown[]).includes(rating);
  return rated && typeof comment === "string" ? { rating: rating as number | null, comment } : null;
}

const timestamp = (value: unknown) =>
  typeof value === "string" && !Number.isNaN(Date.parse(value)) ? value : undefined;

/** The draft's `$meta`, with anything but a parseable date dropped. */
export function readReviewDraftMeta(key: string): DraftMeta {
  const meta: DraftMeta | null = readDraftMeta(key);
  return { savedAt: timestamp(meta?.savedAt), baseUpdatedAt: timestamp(meta?.baseUpdatedAt) };
}

/**
 * Whether saving a draft would overwrite a Review it did not start from (#262). A draft with no base was
 * started before any Review existed, so one that exists now is newer.
 */
export function isStaleReviewDraft(baseUpdatedAt: string | undefined, savedUpdatedAt: string | undefined): boolean {
  if (savedUpdatedAt === undefined) return false;
  return baseUpdatedAt === undefined || Date.parse(savedUpdatedAt) > Date.parse(baseUpdatedAt);
}

/**
 * Stores the fields while they differ from the saved Review, and removes them once they match. A stored
 * draft keeps the base it started from if `authorId` wrote it; only a new one takes `savedUpdatedAt`.
 * Returns whether the fields differ.
 */
export function keepReviewDraft(
  key: string,
  draft: ReviewDraft,
  saved: ReviewDraft,
  authorId: string,
  savedUpdatedAt?: string,
): boolean {
  if (draft.rating === saved.rating && normalizeText(draft.comment) === saved.comment) {
    clearDraft(key);
    return false;
  }
  const base = readReviewDraft(key, authorId) ? readReviewDraftMeta(key).baseUpdatedAt : savedUpdatedAt;
  writeDraft(key, draft, base, authorId);
  return true;
}
