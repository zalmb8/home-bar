// #75: a finished graceful shutdown leaves no force-exit timer behind.
// Next ends its own signal cleanup with process.exit(), which must not cut the sequence short.
import { afterEach, describe, expect, it, vi } from "vitest";

const signals = ["SIGTERM", "SIGINT"] as const;
const saved = signals.map((signal) => [signal, process.rawListeners(signal)] as const);

vi.mock("@/env", () => ({ getEnv: () => ({ SKIP_STARTUP_CHECKS: true }) }));
const { closeDb } = vi.hoisted(() => ({ closeDb: vi.fn(async () => {}) }));
vi.mock("@/db", () => ({ closeDb, getDb: () => ({}) }));
vi.mock("@/modules/access/bootstrap", () => ({
  bootstrapGuestAccessPolicy: async () => {},
  reconcileApiTokenGeneration: async () => {},
}));
vi.mock("@/modules/media/outbox", () => ({
  startOutboxRetrySweeper: () => () => {},
  startOrphanMediaSweeper: () => () => {},
  stopMediaOutboxDrain: async () => {},
}));

afterEach(() => {
  for (const [signal, listeners] of saved) {
    process.removeAllListeners(signal);
    for (const listener of listeners) process.on(signal, listener as NodeJS.SignalsListener);
  }
  vi.useRealTimers();
  vi.resetModules();
  closeDb.mockClear();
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

  /** Boots with a stand-in for Next's signal listener, which ends by calling process.exit(code). */
  async function signalWithInheritedExit(signal: "SIGTERM" | "SIGINT", code: number) {
    for (const name of signals) process.removeAllListeners(name);
    process.on(signal, () => process.exit(code));
    const exit = vi.spyOn(process, "exit").mockImplementation((() => {}) as never);
    vi.stubEnv("NEXT_RUNTIME", "nodejs");
    const { register, registerShutdownHook } = await import("@/instrumentation");
    await register();
    const hook = vi.fn();
    registerShutdownHook("probe", hook);

    vi.useFakeTimers();
    process.emit(signal, signal);
    await vi.advanceTimersByTimeAsync(0);
    return { exit, hook };
  }

  it.each([
    ["SIGTERM", 143],
    ["SIGINT", 130],
  ] as const)("runs the whole sequence when %s cleanup exits with %i", async (signal, code) => {
    const { exit, hook } = await signalWithInheritedExit(signal, code);

    expect(hook).toHaveBeenCalledOnce();
    expect(closeDb).toHaveBeenCalledOnce();
    expect(exit).toHaveBeenCalledExactlyOnceWith(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    ["SIGTERM", 1],
    ["SIGTERM", 130],
    ["SIGINT", 143],
  ] as const)("exits at once when %s cleanup fails with %i", async (signal, code) => {
    const { exit, hook } = await signalWithInheritedExit(signal, code);

    // The mocked exit returns, so the sequence carries on; the real one would have ended here.
    expect(exit).toHaveBeenNthCalledWith(1, code);
    expect(exit.mock.invocationCallOrder[0]!).toBeLessThan(hook.mock.invocationCallOrder[0]!);
  });
});
