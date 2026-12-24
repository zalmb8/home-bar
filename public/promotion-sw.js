// Offline app shell for /promotion (STR-032). Holds only the document and /_next/static assets:
// never /api/*, never the display media cache, so no household data can enter it.

const SHELL_CACHE_PREFIX = "homebar-promo-shell-";
const SHELL_CACHE = `${SHELL_CACHE_PREFIX}v1`;
const DOCUMENT_PATH = "/promotion";
const STATIC_PREFIX = "/_next/static/";
const STATIC_REFERENCE = /(?<=["'(=\s,])\/_next\/static\/[^"'\s\\<>(),]+/g;
const SHELL_FETCH_TIMEOUT_MS = 30_000;
const NAVIGATION_TIMEOUT_MS = 10_000;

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

/** Runs a fetch and whatever consumes its body under one deadline. */
async function withDeadline(timeoutMs, task) {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), timeoutMs);
  try {
    return await task(abort.signal);
  } finally {
    clearTimeout(timer);
  }
}

const isStorable = (response) => response.status === 200 && !response.redirected;

/** Stores a 200 response; anything else (or a failure) reports false. */
async function fetchInto(cache, url) {
  try {
    return await withDeadline(SHELL_FETCH_TIMEOUT_MS, async (signal) => {
      const response = await fetch(url, { signal });
      if (!isStorable(response)) return false;
      await cache.put(url, response);
      return true;
    });
  } catch {
    return false;
  }
}

/** Downloads the document without storing it, so it cannot go in ahead of its assets. */
async function fetchDocument() {
  return withDeadline(SHELL_FETCH_TIMEOUT_MS, async (signal) => {
    const response = await fetch(DOCUMENT_PATH, { credentials: "same-origin", cache: "no-store", signal });
    if (!isStorable(response)) return null;
    return { html: await response.text(), headers: response.headers };
  });
}

async function cacheShell(assetUrls) {
  const page = await fetchDocument();
  if (!page) return;
  // The page may name assets newer than the client's list.
  const referenced = (page.html.match(STATIC_REFERENCE) ?? []).map((url) => url.replaceAll("&amp;", "&"));
  const wanted = new Set([...assetUrls, ...referenced].map(toStaticUrl).filter(Boolean));
  const cache = await caches.open(SHELL_CACHE);
  const results = await Promise.all([...wanted].map((url) => fetchInto(cache, url)));
  // Keep the previous document and its assets unless the new set is complete.
  if (results.includes(false)) return;
  await cache.put(DOCUMENT_PATH, new Response(page.html, { status: 200, headers: page.headers }));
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
  const cached = await matchShell(DOCUMENT_PATH);
  try {
    // Only give up on a slow network when there is something to fall back to.
    // The timer is cleared once headers arrive, leaving the body to stream.
    const response = cached
      ? await withDeadline(NAVIGATION_TIMEOUT_MS, (signal) => fetch(request, { signal }))
      : await fetch(request);
    return response.status < 500 ? response : (cached ?? response);
  } catch {
    return cached ?? Response.error();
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
