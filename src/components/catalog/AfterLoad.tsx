"use client";

import { useSyncExternalStore, type ReactNode } from "react";

/** How long to wait for `load` before mounting anyway, so one stalled eager photo cannot blank the rest. */
export const AFTER_LOAD_FALLBACK_MS = 2_500;

// One `load` listener and one timer, shared by every mounted instance.
const subscribers = new Set<() => void>();
let timer: ReturnType<typeof setTimeout> | undefined;
let timedOut = false;

const isLoaded = () => timedOut || document.readyState === "complete";

function stopWaiting() {
  window.removeEventListener("load", notifyAll);
  clearTimeout(timer);
  timer = undefined;
}

function notifyAll() {
  stopWaiting();
  subscribers.forEach((notify) => notify());
}

function fallBack() {
  timedOut = true;
  notifyAll();
}

const subscribe = (notify: () => void) => {
  subscribers.add(notify);
  if (timer === undefined && !isLoaded()) {
    window.addEventListener("load", notifyAll);
    timer = setTimeout(fallBack, AFTER_LOAD_FALLBACK_MS);
  }
  return () => {
    subscribers.delete(notify);
    if (subscribers.size === 0) stopWaiting();
  };
};

/**
 * Mounts `children` once the page has loaded, or after `AFTER_LOAD_FALLBACK_MS` if it has not.
 * On a slow link Chrome fetches `loading="lazy"` images well below the fold straight away, which
 * starves the eager ones (NFR-002).
 */
export function AfterLoad({ children }: { children: ReactNode }) {
  const loaded = useSyncExternalStore(subscribe, isLoaded, () => false);
  return loaded ? children : <noscript>{children}</noscript>;
}
