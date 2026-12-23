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

let registration: Promise<void> | undefined;

export async function register(): Promise<void> {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    registration ??= (async () => {
      try {
        const { getEnv } = await import("@/env");
        const { closeDb } = await import("@/db");

        const env = getEnv();
        if (env.SKIP_STARTUP_CHECKS !== true) await assertLibheifAvailable();
        await runStartupHooks();

        for (const signal of ["SIGTERM", "SIGINT"] as const) {
          process.once(signal, async () => {
            await runShutdownHooks();
            await closeDb().catch(() => console.error("[shutdown] closing the database pool failed"));
            // Next's own handler, when installed, closes the server and exits.
            if (process.listenerCount(signal) === 0) process.exit(0);
          });
        }
      } catch (error) {
        // Only these two error types have messages known to be free of secrets.
        const safe =
          error instanceof Error &&
          ["EnvValidationError", "LibheifUnavailableError"].includes(error.name);
        const reason = safe ? error.message : error instanceof Error ? error.name : "unknown error";
        console.error(`[startup] boot aborted: ${reason}`);
        process.exit(1);
      }
    })();
    await registration;
  }
}
