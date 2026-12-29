// Pure helpers shared by Server Components and client components.

/** A same-origin path without any stale `authError`, for use as a sign-in `returnTo`. */
export function stripAuthError(path: string): string {
  const url = new URL(path, "http://return.invalid");
  url.searchParams.delete("authError");
  return `${url.pathname}${url.search}${url.hash}`;
}

export const signInHref = (returnTo: string) =>
  `/auth/google/start?returnTo=${encodeURIComponent(stripAuthError(returnTo))}`;

/** `XXXX-XXXX` when the input holds exactly eight characters besides spaces and dashes, else "". */
export function formatPairingCode(raw: string | string[] | undefined): string {
  const code = typeof raw === "string" ? raw.replace(/[\s-]/g, "").toUpperCase() : "";
  return /^[0-9A-Z]{8}$/.test(code) ? `${code.slice(0, 4)}-${code.slice(4)}` : "";
}

export function initialsOf(name: string): string {
  const words = name.trim().split(/\s+/).filter(Boolean);
  return words.slice(0, 2).map((word) => Array.from(word)[0]!.toUpperCase()).join("") || "?";
}

/** "2 reviews and 1 photo". Zero counts are left out, so this is empty when every count is zero. */
export const countPhrase = (...counts: [count: number, noun: string][]) =>
  counts
    .filter(([count]) => count > 0)
    .map(([count, noun]) => `${count} ${noun}${count === 1 ? "" : "s"}`)
    .join(" and ");
