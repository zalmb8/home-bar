// Pure helpers for the review screens, shared with their unit tests.

/** The server's plain-text normalization (STR-027), so the live counter agrees with what is stored. */
export function normalizeText(value: string): string {
  const trimmed = value
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, "")
    .trim();
  // NFC is quadratic in a long run of combining marks. The server refuses text this long unnormalized too,
  // and it is far over either limit however it is counted.
  return trimmed.length > MAX_COMMENT * 8 ? trimmed : trimmed.normalize("NFC");
}

export const countCodePoints = (value: string) => Array.from(normalizeText(value)).length;

export const MAX_COMMENT = 1000;
export const MAX_REASON = 250;

export const RATINGS = [1, 1.5, 2, 2.5, 3, 3.5, 4, 4.5, 5] as const;

/** A tap on star `star` picks that many; a second tap on the same star takes half back, down to 1. */
export const tapRating = (current: number | null, star: number) => (star > 1 && current === star ? star - 0.5 : star);

/** The half step under a slide `offset` px into a star row `width` px wide, held to 1 to 5. */
export function ratingAtPosition(offset: number, width: number): number {
  return Math.min(5, Math.max(1, Math.ceil((offset / width) * 10) / 2));
}

const RATING_LABELS = ["Poor", "Fair", "Good", "Great", "Superb"] as const;

/** A half step keeps the word of the whole star below it. */
export const ratingLabel = (rating: number) => RATING_LABELS[Math.floor(rating) - 1]!;

export const ratingValueText = (rating: number | null) =>
  rating === null ? "No rating selected" : `${rating.toFixed(1)} out of 5 stars`;

/** Whether what is on screen could reach the Promotion Mode TV, so the notice has to show. */
export const isTvEligible = (rating: number | null, comment: string) =>
  rating !== null && rating >= 4 && normalizeText(comment).length > 0;

/**
 * The `reason` member of a hide request: absent keeps the stored reason, `null` clears it.
 * `stored` is null for a Review that is not hidden yet.
 */
export function hideBody(input: string, stored: string | null): { reason?: string | null } {
  const next = normalizeText(input);
  if (next === (stored ?? "")) return {};
  return { reason: next === "" ? null : next };
}
