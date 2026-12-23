import sharp from "sharp";

import { ServiceUnavailableError } from "@/lib/http/errors";

// Process-wide hardening, set here so every module that takes a transform slot gets it.
// Only the loaders for accepted formats may parse input, which keeps SVG and the rest out.
sharp.block({ operation: ["VipsForeignLoad"] });
sharp.unblock({
  operation: [
    "VipsForeignLoadJpeg",
    "VipsForeignLoadPng",
    "VipsForeignLoadWebp",
    "VipsForeignLoadHeif",
  ],
});
// The operation cache and extra libvips threads cost memory a 512 MB container does not have,
// and multi-threaded decoding can intermittently accept truncated input.
sharp.cache(false);
sharp.concurrency(1);

export const MAX_CONCURRENT_TRANSFORMS = 2;
export const QUEUE_TIMEOUT_MS = 3000;

const RETRY_AFTER_SECONDS = 5;

let activeCount = 0;
/** FIFO; calling a waiter hands it the slot of the job that just finished. */
const waiters: (() => void)[] = [];

export function getActiveSharpSlotCount(): number {
  return activeCount;
}

function acquire(): Promise<void> {
  if (activeCount < MAX_CONCURRENT_TRANSFORMS) {
    activeCount += 1;
    return Promise.resolve();
  }
  return new Promise<void>((resolve, reject) => {
    const grant = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      waiters.splice(waiters.indexOf(grant), 1);
      reject(
        new ServiceUnavailableError("The image pipeline is busy.", RETRY_AFTER_SECONDS, {
          reason: "image_pipeline_busy",
          retryAfterSeconds: RETRY_AFTER_SECONDS,
        }),
      );
    }, QUEUE_TIMEOUT_MS);
    waiters.push(grant);
  });
}

function release(): void {
  const next = waiters.shift();
  // The count is unchanged on hand-over, so a newcomer cannot overtake the queue.
  if (next) next();
  else activeCount -= 1;
}

/** Runs sharp work under the one per-process limit shared by photo and avatar ingestion. */
export async function withSharpSlot<T>(fn: () => Promise<T>): Promise<T> {
  await acquire();
  try {
    return await fn();
  } finally {
    release();
  }
}
