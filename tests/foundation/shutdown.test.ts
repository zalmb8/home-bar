// #75: a finished graceful shutdown leaves no force-exit timer behind.
import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";

const signals = ["SIGTERM", "SIGINT"] as const;
const saved = signals.map((signal) => [signal, process.rawListeners(signal)] as const);

vi.mock("@/env", () => ({ getEnv: () => ({ SKIP_STARTUP_CHECKS: true }) }));
vi.mock("@/db", () => ({ closeDb: async () => {}, getDb: () => ({}) }));
vi.mock("@/modules/access/bootstrap", () => ({
  bootstrapGuestAccessPolicy: async () => {},
  reconcileApiTokenGeneration: async () => {},
}));
vi.mock("@/modules/media/outbox", () => ({
  startOutboxRetrySweeper: () => () => {},
  startOrphanMediaSweeper: () => () => {},
}));

afterEach(() => {
  for (const [signal, listeners] of saved) {
    process.removeAllListeners(signal);
    for (const listener of listeners) process.on(signal, listener as NodeJS.SignalsListener);
  }
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("graceful shutdown", () => {
  it("clears the force-exit timer before exiting", async () => {
    for (const signal of signals) process.removeAllListeners(signal);
    const exit = vi.spyOn(process, "exit").mockImplementation((() => {}) as never);
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.stubEnv("NEXT_RUNTIME", "nodejs");
    await (await import("@/instrumentation")).register();

    vi.useFakeTimers();
    process.emit("SIGTERM", "SIGTERM");
    await vi.advanceTimersByTimeAsync(0);

    expect(exit).toHaveBeenCalledExactlyOnceWith(0);
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(exit).toHaveBeenCalledOnce();
    expect(error).not.toHaveBeenCalled();
  });
});

describe("railway.toml", () => {
  // #3: Railway's default drain window is 0s, which sends SIGKILL before shutdown can finish.
  it("gives shutdown at least 10s between SIGTERM and SIGKILL", () => {
    const toml = readFileSync(new URL("../../railway.toml", import.meta.url), "utf8");
    const deploy = toml.split(/^(?=\[)/m).find((section) => section.startsWith("[deploy]"));
    const seconds = deploy?.match(/^drainingSeconds[ \t]*=[ \t]*(\d+)[ \t]*(?:#.*)?$/m)?.[1];

    expect(Number(seconds)).toBeGreaterThanOrEqual(10);
  });
});
