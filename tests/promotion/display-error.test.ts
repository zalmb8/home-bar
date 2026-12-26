// STR-033 RES-N2: the /promotion error boundary shows no data and retries by itself.
import { readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const effects: Array<() => void | (() => void)> = [];
vi.mock("react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react")>()),
  useEffect: (effect: () => void | (() => void)) => void effects.push(effect),
}));

/** A fresh module each time, so one test's backoff never carries into the next. */
async function boundary() {
  vi.resetModules();
  return import("@/app/promotion/error");
}

type Boundary = Awaited<ReturnType<typeof boundary>>;

/** Renders the screen and runs its effect, as a mount would. Returns the markup and the unmount. */
function mount({ default: PromotionError }: Boundary, reset: () => void, error = new Error("boom")) {
  effects.length = 0;
  const html = renderToStaticMarkup(createElement(PromotionError, { error, reset }));
  const cleanup = effects[0]!();
  return { html, unmount: () => cleanup?.() };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "performance"] });
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("the Promotion Display error boundary", () => {
  it("shows the standby screen and nothing from the error", async () => {
    const error = Object.assign(new Error("Alpha Fizz by Ada First"), { digest: "digest-123" });
    error.stack = "Error: secret-stack-frame";
    const { html, unmount } = mount(await boundary(), () => {}, error);
    unmount();

    expect(html.replace(/<[^>]*>/g, "")).toBe("Home Bar — Reconnecting...");
    expect(html).not.toMatch(/Alpha|Ada|secret-stack|digest-123/);
    for (const name of ["h-dvh", "w-screen", "cursor-none", "overflow-hidden", "bg-neutral-950", "select-none"]) {
      expect(html).toContain(name);
    }
  });

  it("retries with chained, capped backoff while it stays mounted", async () => {
    const interval = vi.spyOn(globalThis, "setInterval");
    const reset = vi.fn();
    const { unmount } = mount(await boundary(), reset);

    for (const [index, delay] of [5_000, 10_000, 20_000, 40_000, 60_000, 60_000, 60_000].entries()) {
      // Only ever one timer pending.
      expect(vi.getTimerCount()).toBe(1);
      vi.advanceTimersByTime(delay - 1);
      expect(reset).toHaveBeenCalledTimes(index);
      vi.advanceTimersByTime(1);
      expect(reset).toHaveBeenCalledTimes(index + 1);
    }
    expect(interval).not.toHaveBeenCalled();
    unmount();
  });

  it("keeps backing off when a failed retry mounts a new screen", async () => {
    const fresh = await boundary();
    const reset = vi.fn();
    const first = mount(fresh, reset);
    vi.advanceTimersByTime(5_000);
    first.unmount();
    vi.advanceTimersByTime(60_000);

    const second = mount(fresh, reset);
    vi.advanceTimersByTime(9_999);
    expect(reset).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1);
    expect(reset).toHaveBeenCalledTimes(2);
    second.unmount();
  });

  it("starts over at 5s once a retry has held", async () => {
    const fresh = await boundary();
    const reset = vi.fn();
    const first = mount(fresh, reset);
    vi.advanceTimersByTime(5_000);
    first.unmount();
    vi.advanceTimersByTime(fresh.RETRY_RESET_AFTER_MS + 1);

    const later = mount(fresh, reset);
    vi.advanceTimersByTime(5_000);
    expect(reset).toHaveBeenCalledTimes(2);
    later.unmount();
  });

  it("cancels the pending retry on unmount", async () => {
    const reset = vi.fn();
    mount(await boundary(), reset).unmount();
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(600_000);
    expect(reset).not.toHaveBeenCalled();
  });

  it("never names setInterval", () => {
    expect(readFileSync("src/app/promotion/error.tsx", "utf8")).not.toContain("setInterval");
  });
});
