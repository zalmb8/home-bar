"use client";

import { useSyncExternalStore, type ReactNode } from "react";

const subscribe = (notify: () => void) => {
  window.addEventListener("load", notify);
  return () => window.removeEventListener("load", notify);
};

/**
 * Mounts `children` once the page has loaded. On a slow link Chrome fetches `loading="lazy"`
 * images well below the fold straight away, which starves the eager ones (NFR-002).
 */
export function AfterLoad({ children }: { children: ReactNode }) {
  const loaded = useSyncExternalStore(subscribe, () => document.readyState === "complete", () => false);
  return loaded ? children : <noscript>{children}</noscript>;
}
