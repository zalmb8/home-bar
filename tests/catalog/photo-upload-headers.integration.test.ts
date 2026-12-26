// #83: the headers on the photo upload path, which src/middleware.ts leaves out. Needs
// `npm run build` first: only the real server merges next.config.ts headers with the route's.
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import http, { type IncomingMessage } from "node:http";
import { createServer, type AddressInfo } from "node:net";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { createMigratedDb, type EphemeralDb } from "../foundation/helpers/pg-fixtures";

const PHOTOS = "/api/v1/cocktails/0190a000-0000-7000-8000-000000000000/photos";
const serverPath = path.resolve(".next/standalone/server.js");

let database: EphemeralDb | undefined;
let port: number;
let server: ChildProcess | undefined;
let output = "";

async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((resolve, reject) => probe.once("error", reject).listen(0, "127.0.0.1", resolve));
  const { port: free } = probe.address() as AddressInfo;
  await new Promise((resolve) => probe.close(resolve));
  return free;
}

beforeAll(async () => {
  if (!existsSync(serverPath)) throw new Error("Run `npm run build` before this test.");
  port = await freePort();
  // No request here reads the database, but the server's startup does and exits if it is not migrated.
  database = await createMigratedDb("homebar_w3_headers");
  server = spawn(process.execPath, [serverPath], {
    env: {
      ...process.env,
      NODE_ENV: "production",
      APP_ENV: "test",
      PORT: String(port),
      HOSTNAME: "127.0.0.1",
      APP_ORIGIN: "http://127.0.0.1",
      DATABASE_URL: database.url,
      APP_SIGNING_SECRET: "0123456789abcdef".repeat(4),
      COHOST_ALLOWLIST: "host@example.test",
      GOOGLE_CLIENT_ID: "test-client",
      GOOGLE_CLIENT_SECRET: "test-secret",
      TRUSTED_PROXY_IP_HEADER: "x-forwarded-for",
      MEDIA_STORE_MODE: "local",
      // The host's prebuilt sharp cannot decode HEIC.
      SKIP_STARTUP_CHECKS: "true",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  server.stdout!.on("data", (chunk) => (output += chunk));
  server.stderr!.on("data", (chunk) => (output += chunk));
  await vi.waitFor(
    () => {
      if (server!.exitCode !== null || server!.signalCode !== null) throw new Error(`server exited before readiness: ${output}`);
      if (!output.includes("Ready in")) throw new Error(`server is not ready: ${output}`);
    },
    { timeout: 30_000, interval: 200 },
  );
}, 60_000);

afterAll(async () => {
  if (server && server.exitCode === null && server.signalCode === null) {
    const exited = new Promise((resolve) => server!.once("exit", resolve));
    server.kill("SIGKILL");
    await exited;
  }
  await database?.drop();
});

/** Through node:http, whose `rawHeaders` shows a header sent twice. */
function send(method: string, url: string, body?: string): Promise<IncomingMessage> {
  return new Promise((resolve, reject) => {
    const request = http.request({ host: "127.0.0.1", port, method, path: url }, (response) => {
      response.resume();
      response.on("end", () => resolve(response));
    });
    request.on("error", reject);
    if (body !== undefined) request.setHeader("content-type", "application/json");
    request.end(body);
  });
}

function values(response: IncomingMessage, name: string): string[] {
  return response.rawHeaders.filter((_, i, raw) => i % 2 === 1 && raw[i - 1]!.toLowerCase() === name);
}

function expectStaticHeaders(response: IncomingMessage) {
  expect(values(response, "x-robots-tag")).toEqual(["noindex, nofollow"]);
  expect(values(response, "x-content-type-options")).toEqual(["nosniff"]);
  expect(values(response, "referrer-policy")).toEqual(["strict-origin-when-cross-origin"]);
  expect(values(response, "x-frame-options")).toEqual(["DENY"]);
  expect(values(response, "content-security-policy")).toEqual(["default-src 'none'; frame-ancestors 'none'"]);
}

describe("photo upload path headers on the built server", () => {
  it.each([
    ["GET", 405],
    ["HEAD", 405],
    ["PUT", 405],
    ["PATCH", 405],
    ["DELETE", 405],
    ["OPTIONS", 204],
    ["POST", 401],
  ])("sends each header once on %s", async (method, status) => {
    const response = await send(method, PHOTOS);
    expect(response.statusCode).toBe(status);
    expectStaticHeaders(response);
    expect(values(response, "x-request-id")).toEqual([expect.stringMatching(/^req_[0-9a-f]{32}$/)]);
    if (method !== "POST") expect(values(response, "allow")).toEqual(["OPTIONS, POST"]);
  });

  // A known gap: Next 15.5 sends its own redirects with neither `headers()` values nor middleware.
  it("redirects the trailing-slash form with a 308", async () => {
    const response = await send("POST", `${PHOTOS}/`);
    expect([response.statusCode, response.headers.location]).toEqual([308, PHOTOS]);
  });

  it("buffers at most 512 KiB of a body on a middleware path", async () => {
    const response = await send("POST", "/api/v1/ingredients", "x".repeat(700_000));
    expect(response.statusCode).toBe(401);
    await vi.waitFor(() => expect(output).toMatch(/Request body exceeded 512KB/));
  });
});
