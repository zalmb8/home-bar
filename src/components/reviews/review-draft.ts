// A Guest's unsaved Review, kept for one tab across a re-sign-in (#238). The `hb_draft:` prefix is what
// lets sign-out sweep it.
import { clearDraft, DRAFT_PREFIX, readDraft, writeDraft } from "@/components/catalog/admin/draft-storage";

import { normalizeText, RATINGS } from "./text";

export type ReviewDraft = { rating: number | null; comment: string };

export const reviewDraftKey = (cocktailId: string) => `${DRAFT_PREFIX}review:${cocktailId}`;

/** Storage is untrusted: anything but a well-formed draft reads as none. */
export function readReviewDraft(key: string): ReviewDraft | null {
  const { rating, comment } = readDraft<ReviewDraft>(key) ?? {};
  const rated = rating === null || (RATINGS as readonly unknown[]).includes(rating);
  return rated && typeof comment === "string" ? { rating: rating as number | null, comment } : null;
}

/** Stores the fields while they differ from the saved Review, and removes them once they match. */
export function keepReviewDraft(key: string, draft: ReviewDraft, saved: ReviewDraft): void {
  if (draft.rating === saved.rating && normalizeText(draft.comment) === saved.comment) clearDraft(key);
  else writeDraft(key, draft);
}
