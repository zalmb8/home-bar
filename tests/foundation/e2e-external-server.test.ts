// Issue #137: a server log only counts when the running server writes to it, and a bad E2E_PORT or
// E2E_BASE_URL names both. The database check is in e2e-external-server.integration.test.ts.
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { readLiveServerLog } from "../support/e2e-external-server";

describe("readLiveServerLog", () => {
  let server: Server;
  let origin: string;
  let dir: string;
  let logFile: string;
  /** Where the fake server writes; undefined once its output is no longer captured. */
  let captured: string | undefined;
  let requests = 0;

  beforeAll(async () => {
    server = createServer((_request, response) => {
      const requestId = `req_${++requests}_marker`;
      // Later than the response, as through `docker logs -f`.
      const path = captured;
      if (path) setTimeout(() => appendFileSync(path, `{"requestId":"${requestId}"}\n`), 25);
      response.writeHead(303, { "x-request-id": requestId, location: "/gate" }).end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => {
    server.close();
  });
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "home-bar-logtest-"));
    logFile = join(dir, "server.log");
    captured = undefined;
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("returns the log once this call's line reaches it", async () => {
    writeFileSync(logFile, "Ready in 1ms\n");
    captured = logFile;
    expect(await readLiveServerLog(origin, logFile)).toContain(`req_${requests}_marker`);
  });

  it.concurrent.each([
    ["left over from an earlier run", "Ready in 1ms\n{\"requestId\":\"req_0_marker\"}\n"],
    ["empty", ""],
    ["missing", undefined],
  ])("refuses a log that is %s", async (_case, content) => {
    // Its own directory: these run at once, and the shared one is replaced before each test.
    const own = mkdtempSync(join(tmpdir(), "home-bar-logtest-"));
    const file = join(own, "server.log");
    try {
      if (content !== undefined) writeFileSync(file, content);
      // Longer than the 50 ms between polls, so the log is read more than once.
      await expect(readLiveServerLog(origin, file, 60)).rejects.toThrow(/no output from this run/);
    } finally {
      rmSync(own, { recursive: true, force: true });
    }
  });
});

describe("E2E address errors", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it.each([
    ["an invalid port", { E2E_PORT: "nope", E2E_BASE_URL: "" }],
    ["an invalid address", { E2E_PORT: "", E2E_BASE_URL: "localhost:3100" }],
  ])("name both variables for %s", async (_case, env) => {
    vi.resetModules();
    for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
    const error = await import("../support/server").then(
      () => undefined,
      (thrown: Error) => thrown,
    );
    expect(error?.message).toContain("E2E_PORT");
    expect(error?.message).toContain("E2E_BASE_URL");
  });
});
