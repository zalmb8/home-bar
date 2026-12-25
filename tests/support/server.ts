// Where the server under test listens. Shared by playwright.config.ts and the e2e specs.
const port = process.env.E2E_PORT || "3000";

/** Set when the tests run against a server started separately, not one Playwright starts. */
export const EXTERNAL_SERVER = Boolean(process.env.E2E_BASE_URL);

export const LOCAL_PORT = port;

function originOf(address: string): string {
  const url = URL.canParse(address) ? new URL(address) : undefined;
  // Without a scheme, "localhost:3100" parses too, as the protocol "localhost:" with the origin "null".
  if (url?.protocol !== "http:" && url?.protocol !== "https:") {
    throw new Error(`E2E_BASE_URL must be an http or https address, such as http://127.0.0.1:3100, not "${address}"`);
  }
  return url.origin;
}

export const ORIGIN = originOf(process.env.E2E_BASE_URL || `http://127.0.0.1:${port}`);
