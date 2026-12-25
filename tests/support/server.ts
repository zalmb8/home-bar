// Where the server under test listens. Shared by playwright.config.ts and the e2e specs.
const port = process.env.E2E_PORT || "3000";

/** Set when the tests run against a server started separately, not one Playwright starts. */
export const EXTERNAL_SERVER = Boolean(process.env.E2E_BASE_URL);

export const LOCAL_PORT = port;

export const ORIGIN = new URL(process.env.E2E_BASE_URL || `http://127.0.0.1:${port}`).origin;
