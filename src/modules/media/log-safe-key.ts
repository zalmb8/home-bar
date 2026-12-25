const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const COCKTAIL_PHOTO_KEY = new RegExp(`^cocktails/${UUID}/${UUID}/(thumb|detail|display)\\.webp$`, "i");
const AVATAR_KEY = new RegExp(`^avatars/${UUID}/([0-9a-f]{16}\\.webp)$`, "i");

/**
 * The form of a media key that may be written to a log. An avatar key holds its owner's user ID,
 * so only the content hash survives. Anything unrecognised is redacted rather than passed through.
 */
export function logSafeMediaKey(key: string | null): string | null {
  if (key !== null && typeof key !== "string") return "[redacted]";
  if (key === null || COCKTAIL_PHOTO_KEY.test(key)) return key;
  if (!key.startsWith("avatars/")) return "[redacted]";
  const file = AVATAR_KEY.exec(key)?.[1];
  return file ? `avatars/[redacted]/${file}` : "avatars/[redacted]";
}
