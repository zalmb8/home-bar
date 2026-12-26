// The guard shared by everything that migrates, resets or clones a test database (#161).

/**
 * Returns `url` when it is a PostgreSQL URL whose database name ends in _test, and throws otherwise.
 * The message names the variable and never the URL, which carries a password.
 *
 * @param {string | undefined} url
 * @param {string} name The environment variable the URL came from.
 */
export function assertTestDatabaseUrl(url, name) {
  const parsed = url && URL.canParse(url) ? new URL(url) : undefined;
  // Other schemes can take the database from somewhere else than the path (socket: reads ?db=).
  if (!["postgres:", "postgresql:"].includes(parsed?.protocol) || !/^\/[\w-]*_test$/.test(parsed.pathname)) {
    throw new Error(`${name} must name a disposable database ending in _test`);
  }
  return url;
}
