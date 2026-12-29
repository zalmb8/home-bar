// A Guest's unsaved Review, kept for one tab across a re-sign-in (#238). The `hb_draft:` prefix is what
// lets sign-out sweep it.
import { clearDraft, DRAFT_PREFIX, readDraft, readDraftMeta, writeDraft, type DraftMeta } from "@/components/catalog/admin/draft-storage";

import { normalizeText, RATINGS } from "./text";

export type ReviewDraft = { rating: number | null; comment: string };

export const reviewDraftKey = (cocktailId: string) => `${DRAFT_PREFIX}review:${cocktailId}`;

/** Storage is untrusted: anything but a well-formed draft reads as none. */
export function readReviewDraft(key: string): ReviewDraft | null {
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
 * draft keeps the base it started from; only a new one takes `savedUpdatedAt`. Returns whether the
 * fields differ.
 */
export function keepReviewDraft(key: string, draft: ReviewDraft, saved: ReviewDraft, savedUpdatedAt?: string): boolean {
  if (draft.rating === saved.rating && normalizeText(draft.comment) === saved.comment) {
    clearDraft(key);
    return false;
  }
  writeDraft(key, draft, readReviewDraft(key) ? readReviewDraftMeta(key).baseUpdatedAt : savedUpdatedAt);
  return true;
}
