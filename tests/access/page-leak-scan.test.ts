import { EventEmitter } from "node:events";
import type { Page, Response } from "@playwright/test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createLeakScan, withPageListeners } from "./support/page-leak-scan";

const TARGET_CLOSED = "response.allHeaders: Target page, context or browser has been closed";
const HOUSE_CODE = "K7M2-P9QX";
const EMAIL = "guest@example.com";
const API_TOKEN = `hb_tok_${"a".repeat(8)}_${"b".repeat(43)}`;
const JWT = `eyJ${"a".repeat(8)}.eyJ${"b".repeat(8)}.sig`;

interface Stub {
  path?: string;
  status?: number;
  headers?: Record<string, string>;
  allHeaders?: () => Promise<Record<string, string>>;
  syncHeaders?: () => Record<string, string>;
  body?: () => Promise<Buffer>;
}

function stubResponse({ path = "/api/v1/ingredients", status = 200, headers = {}, ...overrides }: Stub = {}) {
  return {
    request: () => ({ method: () => "GET" }),
    url: () => `http://app.example${path}`,
    status: () => status,
    headers: overrides.syncHeaders ?? (() => headers),
    allHeaders: overrides.allHeaders ?? (async () => headers),
    body: overrides.body ?? (async () => Buffer.from("{}")),
  } as unknown as Response;
}

const closed = () => Promise.reject(new Error(TARGET_CLOSED));
const broken = () => Promise.reject(new Error("response.allHeaders: Protocol error"));
const newScan = () =>
  createLeakScan({ houseCode: async () => HOUSE_CODE, readServerLog: async () => "Ready in 1ms\n" });

const unhandled: unknown[] = [];
const onUnhandled = (reason: unknown) => void unhandled.push(reason);
/** Node reports an unhandled rejection once the microtask queue has drained. */
const settle = () => new Promise((resolve) => setImmediate(resolve));

beforeEach(() => {
  unhandled.length = 0;
  process.on("unhandledRejection", onUnhandled);
  vi.stubEnv("E2E_SERVER_LOG", "server.log");
});
afterEach(() => {
  process.off("unhandledRejection", onUnhandled);
  vi.unstubAllEnvs();
});

async function violationsFor(...responses: Response[]) {
  const scan = newScan();
  for (const response of responses) scan.fromPage(response);
  return scan.violations();
}

describe("a response that races with the page closing", () => {
  it.each(["/api/v1/ingredients", "/api/v1/auth/logout"])("leaves no unhandled rejection: %s", async (path) => {
    newScan().fromPage(stubResponse({ path, allHeaders: closed, body: closed }));
    await settle();
    expect(unhandled).toEqual([]);
  });

  it("is not a violation", async () => {
    expect(await violationsFor(stubResponse({ allHeaders: closed, body: closed }))).toEqual([]);
  });
});

describe("any other failed read", () => {
  it("is reported for headers and body", async () => {
    const found = await violationsFor(stubResponse({ allHeaders: broken, body: broken }));
    expect(found).toEqual([
      expect.stringMatching(/^unread headers: GET \/api\/v1\/ingredients 200 .*Protocol error/),
      expect.stringMatching(/^unread body: GET \/api\/v1\/ingredients 200 /),
    ]);
  });

  it("is expected only for the body on a path that navigates away at once", async () => {
    const response = stubResponse({ path: "/api/v1/auth/logout", allHeaders: broken, body: broken });
    expect(await violationsFor(response)).toEqual([
      expect.stringMatching(/^unread headers: GET \/api\/v1\/auth\/logout 200 /),
    ]);
  });

  it("is reported when the response cannot be scanned at all", async () => {
    const response = { ...stubResponse(), url: () => "not a URL" } as Response;
    const found = await violationsFor(response);
    expect(found[0]).toMatch(/^unscanned response: /);
  });
});

describe("leaks", () => {
  const where = "GET /api/v1/ingredients 200";

  it.each([
    ["set-cookie", `a=1\nb=${JWT}`, "JWT"],
    ["set-cookie", `a=1\nb=${API_TOKEN}`, "raw API Token"],
    ["x-debug", `ok, ${EMAIL}`, "email address"],
    ["x-debug", `ok, ${HOUSE_CODE}`, "plaintext House Code"],
  ])("are found in a %s header only allHeaders() returns", async (name, value, label) => {
    const response = stubResponse({ allHeaders: async () => ({ [name]: value }) });
    expect(await violationsFor(response)).toEqual([`${where}: ${label}`]);
  });

  it("are found in a body", async () => {
    const response = stubResponse({ body: async () => Buffer.from(EMAIL) });
    expect(await violationsFor(response)).toEqual([`${where}: email address`]);
  });

  it.each([closed, broken])("are found in headers() when allHeaders() fails", async (allHeaders) => {
    const response = stubResponse({ headers: { "x-debug": EMAIL }, allHeaders });
    expect(await violationsFor(response)).toContain(`${where}: email address`);
  });

  it("are still looked for in the body when both header reads fail", async () => {
    const response = stubResponse({
      allHeaders: broken,
      syncHeaders: () => {
        throw new Error("no headers");
      },
      body: async () => Buffer.from(EMAIL),
    });
    expect(await violationsFor(response)).toContain(`${where}: email address`);
  });
});

describe("late responses", () => {
  it("are ignored once violations() has started", async () => {
    const scan = newScan();
    scan.fromPage(stubResponse());
    const late = vi.fn(closed);
    const first = scan.violations();
    scan.fromPage(stubResponse({ allHeaders: late }));
    await first;
    scan.fromPage(stubResponse({ allHeaders: late }));
    expect(late).not.toHaveBeenCalled();
  });

  it.each([
    ["returns", async () => {}],
    [
      "throws",
      async () => {
        throw new Error("test failed");
      },
    ],
  ])("start no scan once the run that listened %s", async (_, run) => {
    const page = new EventEmitter();
    const scan = newScan();
    const listeners = { response: scan.fromPage, pageerror: vi.fn(), console: vi.fn() };
    await withPageListeners(page as unknown as Page, listeners, run).catch(() => {});

    const late = vi.fn(closed);
    page.emit("response", stubResponse({ allHeaders: late }));
    expect(late).not.toHaveBeenCalled();
    expect(page.eventNames()).toEqual([]);
  });
});
