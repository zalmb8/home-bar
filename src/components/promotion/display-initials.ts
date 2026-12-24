// Deterministic initials for a reviewer with no usable avatar (STR-033 §5).

// Bidi controls and zero-width characters, never initials. The zero-width joiner stays: emoji use it.
const INVISIBLE = /[\p{Cc}\u200B\u200E\u200F\u202A-\u202E\u2060\u2066-\u2069\uFEFF]/gu;

function firstGrapheme(word: string): string {
  if (typeof Intl.Segmenter === "function") {
    for (const { segment } of new Intl.Segmenter().segment(word)) return segment;
  }
  return Array.from(word)[0] ?? "";
}

/** One or two uppercase initials from the first and last word; `?` when there is nothing to show. */
export function computeInitials(name: string): string {
  const words = name.replace(INVISIBLE, " ").split(/\s+/u).filter(Boolean);
  if (words.length === 0) return "?";
  const picked = words.length === 1 ? [words[0]!] : [words[0]!, words[words.length - 1]!];
  return picked.map((word) => firstGrapheme(word).toLocaleUpperCase()).join("");
}
