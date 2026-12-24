// Registers the offline app shell and asks it to store this document's assets (STR-033 §0).

const SCOPE = "/promotion";
const SHELL_CACHE = "homebar-promo-shell-v1";

function assetUrls(): string[] {
  const found = [
    ...performance.getEntriesByType("resource").map((entry) => entry.name),
    ...[...document.scripts].map((script) => script.src),
    ...[...document.querySelectorAll<HTMLLinkElement>('link[rel="stylesheet"]')].map((link) => link.href),
  ];
  return [...new Set(found.filter((url) => url.includes("/_next/static/")))];
}

async function isStored(urls: string[]): Promise<boolean> {
  const cache = await caches.open(SHELL_CACHE);
  const hits = await Promise.all([SCOPE, ...urls].map((url) => cache.match(url, { ignoreVary: true })));
  return hits.every(Boolean);
}

/** A failure here only costs offline reloads, so it is logged and never thrown. */
export function registerDisplayShell() {
  const supported = "serviceWorker" in navigator;
  if (supported) {
    navigator.serviceWorker.register("/promotion-sw.js", { scope: SCOPE }).catch((error) => {
      console.warn("[promotion] Offline shell registration failed", error);
    });
  }
  let postedTo: ServiceWorker | null = null;
  let busy = false;

  return {
    /**
     * Posts once, then again on a later call if storing failed or the worker changed. Unchanged 304s
     * make no call, so online a retry waits for the next 200, at most until the QR token rolls over.
     */
    cacheShell(): void {
      if (!supported || busy) return;
      busy = true;
      void navigator.serviceWorker.ready
        .then(async ({ active }) => {
          const urls = assetUrls();
          if (!active || (active === postedTo && (await isStored(urls)))) return;
          active.postMessage({ type: "CACHE_SHELL", assetUrls: urls });
          postedTo = active;
        })
        .catch((error) => console.warn("[promotion] Could not cache the offline shell", error))
        .finally(() => {
          busy = false;
        });
    },
  };
}
