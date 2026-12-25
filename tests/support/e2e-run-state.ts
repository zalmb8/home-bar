// What e2e-global-setup.ts and e2e-global-teardown.ts share. Both run in the Playwright runner
// process, and the teardown can start while the setup is still going: on SIGINT Playwright stops
// waiting for the setup, but does not stop it.
export const runState: {
  /** The creation of the run's database and directory, once it has started. */
  preparing?: Promise<void>;
  /** Set when the teardown starts: the setup must create nothing more. */
  tearingDown: boolean;
  onSigterm?: () => void;
} = { tearingDown: false };

/**
 * Playwright has no SIGTERM handler, so SIGTERM would end the run without any teardown. It is passed
 * on as SIGINT, which stops the run cleanly.
 */
export function forwardSigterm(): void {
  let forwarded = false;
  // Stays registered: a repeated SIGTERM, or one during the teardown, must not cut the cleanup short.
  runState.onSigterm = () => {
    if (forwarded || runState.tearingDown) return;
    forwarded = true;
    process.kill(process.pid, "SIGINT");
  };
  process.on("SIGTERM", runState.onSigterm);
}

export function stopForwardingSigterm(): void {
  if (runState.onSigterm) process.off("SIGTERM", runState.onSigterm);
  runState.onSigterm = undefined;
}
