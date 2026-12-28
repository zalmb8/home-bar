// The same bytes as tests/fixtures/sample.heic: a 64x64 HEVC-coded HEIC image.
const MINIMAL_HEIC_BASE64 =
  "AAAAHGZ0eXBoZWljAAAAAG1pZjFoZWljbWlhZgAAAVZtZXRhAAAAAAAAACFoZGxyAAAAAAAAAABw" +
  "aWN0AAAAAAAAAAAAAAAAAAAAACJpbG9jAAAAAERAAAEAAQAAAAABegABAAAAAAAAAJUAAAAjaWlu" +
  "ZgAAAAAAAQAAABVpbmZlAgAAAAABAABodmMxAAAAAA5waXRtAAAAAAABAAAA1mlwcnAAAAC3aXBj" +
  "bwAAAHhodmNDAQNwAAAAkAAAAAAAHvAA/P34+AAADwNgAAEAGEABDAH//wNwAAADAJAAAAMAAAMA" +
  "HroCQGEAAQArQgEBA3AAAAMAkAAAAwAAAwAeoCCBBZbqSSmubgIaDAgAAAMAyAAAAwAIQGIAAQAH" +
  "RAHBcrAiQAAAABNjb2xybmNseAABAA0ABoAAAAAUaXNwZQAAAAAAAABAAAAAQAAAABBwaXhpAAAA" +
  "AAMICAgAAAAXaXBtYQAAAAAAAAABAAEEgQIDBAAAAJ1tZGF0AAAAkSgBrwng1oOYVTHUiyGl8E/v" +
  "2PsbqDhFS9Q8Umgw8LKEMSVcTyndExveopnD97oaSWK3f7zSxcSHX6KYD9fWTkj5EfDkJ+C2fbQ6" +
  "MhbrTRZYVPSw7vyBOrZH2E+XzzxSZwl0uxVQp0HpJXl3/sw/wmSopH6Jc6F8Y+hZ0ptIYrAJTNZc" +
  "ZVGKruLl75CQJyA72oA=";

export type LibheifProbeState = "ok" | "unavailable";

// On globalThis because Next bundles instrumentation and route handlers separately.
const probeCache = globalThis as typeof globalThis & { __homeBarLibheif?: LibheifProbeState };

export function getLibheifProbeState(): LibheifProbeState | undefined {
  return probeCache.__homeBarLibheif;
}

export function setLibheifProbeStateForTest(state: LibheifProbeState): void {
  probeCache.__homeBarLibheif = state;
}

export function resetLibheifProbeForTest(): void {
  delete probeCache.__homeBarLibheif;
}

class LibheifUnavailableError extends Error {
  constructor() {
    super("libheif HEVC decode self-check failed");
    this.name = "LibheifUnavailableError";
  }
}

export async function assertLibheifAvailable(): Promise<void> {
  // The positive runtime test lets the Edge build drop sharp altogether.
  if (process.env.NEXT_RUNTIME !== "edge") {
    try {
      const { default: sharp } = await import("sharp");
      const { info } = await sharp(Buffer.from(MINIMAL_HEIC_BASE64, "base64"))
        .webp({ quality: 80 })
        .toBuffer({ resolveWithObject: true });
      if (!(info.width > 0 && info.height > 0)) throw new LibheifUnavailableError();
      probeCache.__homeBarLibheif = "ok";
    } catch {
      probeCache.__homeBarLibheif = "unavailable";
      throw new LibheifUnavailableError();
    }
  }
}

type Teardown = () => void | Promise<void>;
type StartupHook = () => Promise<void | Teardown>;

const startupHooks: { name: string; fn: StartupHook }[] = [];
const shutdownHooks: { name: string; fn: Teardown }[] = [];

export function registerStartupHook(name: string, fn: StartupHook): void {
  startupHooks.push({ name, fn });
}

export function registerShutdownHook(name: string, fn: Teardown): void {
  shutdownHooks.push({ name, fn });
}

/** Removes each hook before running it, so none runs twice. A throw aborts the sequence. */
async function runStartupHooks(): Promise<void> {
  for (let hook = startupHooks.shift(); hook; hook = startupHooks.shift()) {
    try {
      const teardown = await hook.fn();
      if (typeof teardown === "function") registerShutdownHook(hook.name, teardown);
    } catch (error) {
      console.error(`[startup] hook "${hook.name}" failed`);
      throw error;
    }
  }
}

async function runShutdownHooks(): Promise<void> {
  for (let hook = shutdownHooks.shift(); hook; hook = shutdownHooks.shift()) {
    try {
      await hook.fn();
    } catch {
      console.error(`[shutdown] hook "${hook.name}" failed`);
    }
  }
}

// Docker allows 10s between SIGTERM and SIGKILL. The request drain plus the media outbox's wait and
// settle (OUTBOX_SHUTDOWN_*) stays under the forced exit.
export const DRAIN_TIMEOUT_MS = 5_000;
export const SHUTDOWN_TIMEOUT_MS = 9_000;

type SignalListener = (signal: NodeJS.Signals) => void;

/**
 * Next's server installs SIGTERM/SIGINT listeners before register() runs, and they call
 * process.exit(143 or 130) once the HTTP server has drained, without waiting for anything else. This takes
 * over both signals so that one sequence runs: Next's drain, shutdown hooks, closeDb(), exit.
 */
function installShutdownHandlers(closeDb: () => Promise<void>): void {
  let shuttingDown = false;
  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    const inherited = process.rawListeners(signal) as SignalListener[];
    process.removeAllListeners(signal);
    // Stays registered: a repeated signal must not fall through to Node's default and kill us.
    process.on(signal, () => {
      if (shuttingDown) return;
      shuttingDown = true;
      void shutDown(signal, inherited, closeDb);
    });
  }
}

// What Next exits with after a clean drain. A literal map: this file also compiles for Edge.
const SIGNAL_EXIT_CODES: Partial<Record<NodeJS.Signals, number>> = { SIGTERM: 143, SIGINT: 130 };

/** Runs the inherited listeners and resolves when they ask to exit, or after DRAIN_TIMEOUT_MS. */
function drain(signal: NodeJS.Signals, inherited: SignalListener[], exit: typeof process.exit) {
  return new Promise<void>((resolve) => {
    if (inherited.length === 0) return resolve();
    const timer = setTimeout(resolve, DRAIN_TIMEOUT_MS);
    // Holds back the exit that ends Next's cleanup: 0 or the signal's own code. Any other code is a
    // failure and still exits at once.
    process.exit = ((code?: number) => {
      if (code && code !== SIGNAL_EXIT_CODES[signal]) exit(code);
      clearTimeout(timer);
      resolve();
    }) as typeof process.exit;
    for (const listener of inherited) listener.call(process, signal);
  });
}

async function shutDown(
  signal: NodeJS.Signals,
  inherited: SignalListener[],
  closeDb: () => Promise<void>,
): Promise<void> {
  const exit = process.exit.bind(process);
  const forceExitTimer = setTimeout(() => {
    console.error("[shutdown] timed out; forcing exit");
    exit(1);
  }, SHUTDOWN_TIMEOUT_MS);

  await drain(signal, inherited, exit);
  await runShutdownHooks();
  await closeDb().catch(() => console.error("[shutdown] closing the database pool failed"));
  clearTimeout(forceExitTimer);
  exit(0);
}

/** SQLSTATE or errno code only: driver messages can carry SQL and connection details. */
function safeErrorCode(error: unknown): string | null {
  const failure = error as { code?: unknown; cause?: { code?: unknown } } | null | undefined;
  const code = failure?.cause?.code ?? failure?.code;
  return typeof code === "string" && /^[0-9A-Z_]{2,32}$/.test(code) ? code : null;
}

let registration: Promise<void> | undefined;

export async function register(): Promise<void> {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    registration ??= (async () => {
      try {
        const { getEnv } = await import("@/env");
        const { closeDb, getDb } = await import("@/db");
        const { bootstrapGuestAccessPolicy, reconcileApiTokenGeneration } = await import(
          "@/modules/access/bootstrap"
        );

        const env = getEnv();
        if (env.SKIP_STARTUP_CHECKS !== true) await assertLibheifAvailable();
        // Before the hooks, so a signal during boot still tears down the ones that completed.
        installShutdownHandlers(closeDb);
        // A failed bootstrap aborts boot.
        registerStartupHook("guest-access-policy-bootstrap", async () => {
          await bootstrapGuestAccessPolicy(getDb());
        });
        // A failed reconciliation only warns: each request still checks deployment_gen and fails closed.
        registerStartupHook("api-token-generation-reconcile", async () => {
          try {
            await reconcileApiTokenGeneration(getDb(), env.API_TOKEN_GENERATION);
          } catch (error) {
            console.warn(
              JSON.stringify({ event: "api_token_generation_reconcile_failed", code: safeErrorCode(error) }),
            );
          }
        });
        const { startOutboxRetrySweeper, startOrphanMediaSweeper, stopMediaOutboxDrain } = await import(
          "@/modules/media/outbox"
        );
        // Each hook returns its stop function, which runStartupHooks() registers as a shutdown hook.
        registerStartupHook("startOutboxRetrySweeper", async () => startOutboxRetrySweeper({ intervalMs: 60_000 }));
        registerStartupHook("startOrphanMediaSweeper", async () =>
          startOrphanMediaSweeper({ intervalMs: 21_600_000, graceWindowMs: 86_400_000 }),
        );
        // Last, so its stop waits only after both sweepers have been told to stop.
        registerStartupHook("stopMediaOutboxDrain", async () => () => stopMediaOutboxDrain());
        await runStartupHooks();
      } catch (error) {
        // Only these two error types have messages known to be free of secrets.
        const safe =
          error instanceof Error &&
          ["EnvValidationError", "LibheifUnavailableError"].includes(error.name);
        const reason = safe ? error.message : error instanceof Error ? error.name : "unknown error";
        const code = safeErrorCode(error);
        console.error(`[startup] boot aborted: ${reason}${code ? ` (${code})` : ""}`);
        process.exit(1);
      }
    })();
    await registration;
  }
}
