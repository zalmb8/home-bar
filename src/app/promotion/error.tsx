"use client";

import { useEffect } from "react";

// The display's error boundary (STR-033 RES-N2). Nobody is there to reload the screen, so it retries by
// itself. It shows nothing from the error and no household data (NFR-001).

export const RETRY_DELAYS_MS = [5_000, 10_000, 20_000, 40_000, 60_000] as const;
/** A render that holds this long after a retry starts the backoff over. Longer than the longest delay. */
export const RETRY_RESET_AFTER_MS = 120_000;

// Module scope: a retry that throws again may mount a new boundary, which must not start over at 5s.
let attempts = 0;
let lastRetryAt: number | null = null;

export default function PromotionError({ reset }: { error: Error; reset: () => void }) {
  useEffect(() => {
    if (lastRetryAt !== null && performance.now() - lastRetryAt > RETRY_RESET_AFTER_MS) attempts = 0;
    let timer: ReturnType<typeof setTimeout>;
    // Each retry schedules the next one; recovering unmounts this screen, which cancels it.
    const schedule = () => {
      timer = setTimeout(
        () => {
          attempts += 1;
          lastRetryAt = performance.now();
          schedule();
          reset();
        },
        RETRY_DELAYS_MS[Math.min(attempts, RETRY_DELAYS_MS.length - 1)],
      );
    };
    schedule();
    return () => clearTimeout(timer);
  }, [reset]);

  // The boundary replaces the whole page, <main> included, so this repeats the page's classes.
  return (
    <main className="h-dvh w-screen cursor-none overflow-hidden bg-neutral-950 text-neutral-100 select-none">
      <section className="flex h-full w-full flex-col items-center justify-center gap-[3vh] bg-neutral-950 p-[4vmin] text-center">
        <h1 className="text-5xl font-semibold lg:text-7xl">Home Bar — Reconnecting...</h1>
      </section>
    </main>
  );
}
