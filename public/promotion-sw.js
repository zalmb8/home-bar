// Offline app shell for /promotion (STR-032). Holds only the document and /_next/static assets:
// never /api/*, never the display media cache, so no household data can enter it.

const SHELL_CACHE_PREFIX = "homebar-promo-shell-";
const SHELL_CACHE = `${SHELL_CACHE_PREFIX}v1`;
const DOCUMENT_PATH = "/promotion";
const STATIC_PREFIX = "/_next/static/";

// The server varies the document on request headers an offline reload will not repeat.
const MATCH = { ignoreVary: true };

let pendingShellUpdate = Promise.resolve();

self.addEventListener("install", () => {
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    Promise.all([
      self.clients.claim(),
      caches.keys().then((names) =>
        Promise.all(
          names
            .filter((name) => name.startsWith(SHELL_CACHE_PREFIX) && name !== SHELL_CACHE)
            .map((name) => caches.delete(name)),
        ),
      ),
    ]),
  );
});

function toStaticUrl(value) {
  if (typeof value !== "string") return null;
  try {
    const url = new URL(value, self.location.origin);
    const valid = url.origin === self.location.origin && url.pathname.startsWith(STATIC_PREFIX);
    return valid ? url.href : null;
  } catch {
    return null;
  }
}

/** Stores a 200 response; anything else (or a failure) reports false. */
async function fetchInto(cache, url, init) {
  try {
    const response = await fetch(url, init);
    if (response.status !== 200 || response.redirected) return false;
    await cache.put(url, response);
    return true;
  } catch {
    return false;
  }
}

async function cacheShell(assetUrls) {
  const wanted = new Set(assetUrls.map(toStaticUrl).filter(Boolean));
  const cache = await caches.open(SHELL_CACHE);
  const results = await Promise.all([...wanted].map((url) => fetchInto(cache, url)));
  // Keep the previous document and its assets unless the new set is complete.
  if (results.includes(false)) return;
  const stored = await fetchInto(cache, DOCUMENT_PATH, { credentials: "same-origin", cache: "no-store" });
  if (!stored) return;
  for (const request of await cache.keys()) {
    const url = new URL(request.url, self.location.origin);
    if (url.pathname.startsWith(STATIC_PREFIX) && !wanted.has(url.href)) await cache.delete(request);
  }
}

self.addEventListener("message", (event) => {
  const data = event.data;
  if (!data || data.type !== "CACHE_SHELL" || !Array.isArray(data.assetUrls)) return;
  pendingShellUpdate = pendingShellUpdate.then(() => cacheShell(data.assetUrls)).catch(() => undefined);
  event.waitUntil(pendingShellUpdate);
});

async function matchShell(key) {
  try {
    const cache = await caches.open(SHELL_CACHE);
    return await cache.match(key, MATCH);
  } catch {
    return undefined;
  }
}

async function networkFirstDocument(request) {
  try {
    const response = await fetch(request);
    if (response.status < 500) return response;
    return (await matchShell(DOCUMENT_PATH)) ?? response;
  } catch {
    return (await matchShell(DOCUMENT_PATH)) ?? Response.error();
  }
}

async function cacheFirstStatic(request) {
  const cached = await matchShell(request);
  if (cached) return cached;
  const response = await fetch(request);
  if (response.status === 200) {
    try {
      const cache = await caches.open(SHELL_CACHE);
      await cache.put(request, response.clone());
    } catch {
      // Quota: serve from the network.
    }
  }
  return response;
}

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin || url.pathname.startsWith("/api/")) return;
  if (request.mode === "navigate" && url.pathname === DOCUMENT_PATH) {
    event.respondWith(networkFirstDocument(request));
  } else if (url.pathname.startsWith(STATIC_PREFIX)) {
    event.respondWith(cacheFirstStatic(request));
  }
});
