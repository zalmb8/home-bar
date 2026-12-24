import { afterEach, describe, expect, it, vi } from "vitest";

import { getActiveSharpSlotCount, QUEUE_TIMEOUT_MS, withSharpSlot } from "@/modules/media/semaphore";

function job(name: string, started: string[], exclusive = false) {
  let done!: () => void;
  const gate = new Promise<void>((resolve) => (done = resolve));
  const promise = withSharpSlot(
    () => {
      started.push(name);
      return gate;
    },
    { exclusive },
  );
  return { promise, done };
}
const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

afterEach(() => {
  vi.useRealTimers();
});

describe("exclusive slot acquisition", () => {
  it("waits for both slots, is not overtaken, then hands both on", async () => {
    const started: string[] = [];
    const first = job("first", started);
    const big = job("big", started, true);
    const second = job("second", started);
    const third = job("third", started);
    await tick();
    // One slot is free, but the exclusive head keeps later callers behind it.
    expect(started).toEqual(["first"]);
    expect(getActiveSharpSlotCount()).toBe(1);

    first.done();
    await tick();
    expect(started).toEqual(["first", "big"]);
    expect(getActiveSharpSlotCount()).toBe(2);

    big.done();
    await tick();
    expect(started).toEqual(["first", "big", "second", "third"]);
    expect(getActiveSharpSlotCount()).toBe(2);

    second.done();
    third.done();
    await Promise.all([first.promise, big.promise, second.promise, third.promise]);
    expect(getActiveSharpSlotCount()).toBe(0);
  });

  it("runs queued exclusive jobs one at a time", async () => {
    const started: string[] = [];
    const a = job("a", started, true);
    const b = job("b", started, true);
    await tick();
    expect(started).toEqual(["a"]);
    a.done();
    await tick();
    expect(started).toEqual(["a", "b"]);
    b.done();
    await Promise.all([a.promise, b.promise]);
    expect(getActiveSharpSlotCount()).toBe(0);
  });

  it("releases both slots when the job throws", async () => {
    await expect(
      withSharpSlot(() => Promise.reject(new Error("boom")), { exclusive: true }),
    ).rejects.toThrow("boom");
    expect(getActiveSharpSlotCount()).toBe(0);
  });

  it("lets the waiter behind a timed-out exclusive head take the free slot at once", async () => {
    vi.useFakeTimers();
    const started: string[] = [];
    const first = job("first", started);
    const big = job("big", started, true);
    const rejected = expect(big.promise).rejects.toMatchObject({
      status: 503,
      details: { reason: "image_pipeline_busy", retryAfterSeconds: 5 },
    });
    await vi.advanceTimersByTimeAsync(QUEUE_TIMEOUT_MS - 1000);
    const behind = job("behind", started);
    expect(started).toEqual(["first"]);

    await vi.advanceTimersByTimeAsync(1000);
    await rejected;
    expect(started).toEqual(["first", "behind"]);
    expect(getActiveSharpSlotCount()).toBe(2);

    first.done();
    behind.done();
    await Promise.all([first.promise, behind.promise]);
    expect(getActiveSharpSlotCount()).toBe(0);
  });
});
