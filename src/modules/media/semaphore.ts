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
// The operation cache and extra libvips threads cost memory the 1 GB container should not spend,
// and multi-threaded decoding can intermittently accept truncated input.
sharp.cache(false);
sharp.concurrency(1);

export const MAX_CONCURRENT_TRANSFORMS = 2;
export const QUEUE_TIMEOUT_MS = 3000;

const RETRY_AFTER_SECONDS = 5;

let activeCount = 0;

interface Waiter {
  slots: number;
  grant: () => void;
}
/** Strict FIFO: only the head may take slots, so a waiting exclusive job cannot be starved. */
const waiters: Waiter[] = [];

export function getActiveSharpSlotCount(): number {
  return activeCount;
}

/** Grants slots to waiters from the head for as long as the head fits. */
function drain(): void {
  while (waiters[0] && activeCount + waiters[0].slots <= MAX_CONCURRENT_TRANSFORMS) {
    const head = waiters.shift()!;
    activeCount += head.slots;
    head.grant();
  }
}

function acquire(slots: number): Promise<void> {
  if (waiters.length === 0 && activeCount + slots <= MAX_CONCURRENT_TRANSFORMS) {
    activeCount += slots;
    return Promise.resolve();
  }
  return new Promise<void>((resolve, reject) => {
    const waiter: Waiter = {
      slots,
      grant: () => {
        clearTimeout(timer);
        resolve();
      },
    };
    const timer = setTimeout(() => {
      waiters.splice(waiters.indexOf(waiter), 1);
      reject(
        new ServiceUnavailableError("The image pipeline is busy.", RETRY_AFTER_SECONDS, {
          reason: "image_pipeline_busy",
          retryAfterSeconds: RETRY_AFTER_SECONDS,
        }),
      );
      // A departing exclusive head may have been all that held back the waiters behind it.
      drain();
    }, QUEUE_TIMEOUT_MS);
    waiters.push(waiter);
  });
}

function release(slots: number): void {
  activeCount -= slots;
  drain();
}

/**
 * Runs sharp work under the one per-process limit shared by photo and avatar ingestion.
 * `exclusive` takes every slot, for decodes too large to run beside another one.
 */
export async function withSharpSlot<T>(
  fn: () => Promise<T>,
  { exclusive = false }: { exclusive?: boolean } = {},
): Promise<T> {
  const slots = exclusive ? MAX_CONCURRENT_TRANSFORMS : 1;
  await acquire(slots);
  try {
    return await fn();
  } finally {
    release(slots);
  }
}

/** libvips reports an expired `.timeout()` deadline as "timeout: N% complete". */
export function isSharpTimeout(error: unknown): boolean {
  return error instanceof Error && /\btimeout: \d+% complete/.test(error.message);
}
