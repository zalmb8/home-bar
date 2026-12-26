// Where the server under test listens. Shared by playwright.config.ts and the e2e specs.
import { connect } from "node:net";

/** Set when the tests run against a server started separately, not one Playwright starts. */
export const EXTERNAL_SERVER = Boolean(process.env.E2E_BASE_URL);

function localPort(): string {
  const value = process.env.E2E_PORT || "3000";
  // Each Playwright worker has its own server: E2E_PORT, E2E_PORT + 1, and so on. TEST_PARALLEL_INDEX
  // is set only in a worker process, before it loads the config or a spec.
  const port = Number(value) + Number(process.env.TEST_PARALLEL_INDEX || "0");
  if (!/^\d+$/.test(value) || Number(value) < 1 || port > 65_535) {
    throw new Error(
      `E2E_PORT must be a port number with room for every worker, not "${value}" ` +
        "(or set E2E_BASE_URL to test a server that is already running)",
    );
  }
  return String(port);
}

/** The port of this process's own server. Unused with E2E_BASE_URL, so E2E_PORT is not checked then. */
export const LOCAL_PORT = EXTERNAL_SERVER ? "" : localPort();

function originOf(address: string): string {
  const url = URL.canParse(address) ? new URL(address) : undefined;
  // Without a scheme, "localhost:3100" parses too, as the protocol "localhost:" with the origin "null".
  if (url?.protocol !== "http:" && url?.protocol !== "https:") {
    throw new Error(
      `E2E_BASE_URL must be an http or https address, such as http://127.0.0.1:3100, not "${address}" ` +
        "(or leave it unset, and set E2E_PORT for the servers Playwright starts)",
    );
  }
  return url.origin;
}

export const ORIGIN = originOf(process.env.E2E_BASE_URL || `http://127.0.0.1:${LOCAL_PORT}`);

/** Whether something already listens on this loopback port. */
export function portIsTaken(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ port, host: "127.0.0.1" });
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => resolve(false));
  });
}
