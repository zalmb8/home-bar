// Pure helpers for the review screens, shared with their unit tests.

/** The server's plain-text normalization (STR-027), so the live counter agrees with what is stored. */
export const normalizeText = (value: string) =>
  value
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, "")
    .trim()
    .normalize("NFC");

export const countCodePoints = (value: string) => Array.from(normalizeText(value)).length;

export const MAX_COMMENT = 1000;
export const MAX_REASON = 250;

export const RATINGS = [1, 1.5, 2, 2.5, 3, 3.5, 4, 4.5, 5] as const;

/**
 * The `reason` member of a hide request: absent keeps the stored reason, `null` clears it.
 * `stored` is null for a Review that is not hidden yet.
 */
export function hideBody(input: string, stored: string | null): { reason?: string | null } {
  const next = normalizeText(input);
  if (next === (stored ?? "")) return {};
  return { reason: next === "" ? null : next };
}
