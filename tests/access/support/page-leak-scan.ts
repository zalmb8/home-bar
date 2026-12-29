// The page half of the VER-002 zero-leak scan in access-ui.e2e.spec.ts. It takes its database and server
// log readers as arguments, so that a unit test can drive it with stub responses.
import type { APIResponse, ConsoleMessage, Page, Response } from "@playwright/test";

import { createsApiToken, leaksIn, revealsHouseCode } from "./leak-patterns";

export interface LeakScanSources {
  houseCode(): Promise<string>;
  readServerLog(logFile: string): Promise<string>;
}

/** Signing out and unpairing navigate away at once, which can discard the response body. */
const BODY_MAY_BE_LOST = new Set(["/api/v1/auth/logout", "/api/v1/promotion/displays/local-unpair"]);

interface Scanned {
  method: string;
  url: string;
  status: number;
  headers: Record<string, string>;
  body: string;
}

/** What Playwright rejects with once the page is gone, taking what it had not yet read with it. */
const TARGET_CLOSED = /Target page, context or browser has been closed/;

export interface PageListeners {
  response(response: Response): void;
  pageerror(error: Error): void;
  console(message: ConsoleMessage): void;
}

/** Listens to `page` only while `run` runs, so nothing that arrives afterwards starts new work. */
export async function withPageListeners(page: Page, listeners: PageListeners, run: () => Promise<void>) {
  page.on("response", listeners.response);
  page.on("pageerror", listeners.pageerror);
  page.on("console", listeners.console);
  try {
    await run();
  } finally {
    page.off("response", listeners.response);
    page.off("pageerror", listeners.pageerror);
    page.off("console", listeners.console);
  }
}

/** VER-002 zero-leak scan of what the server sent during one test, and of what it logged. */
export function createLeakScan({ houseCode, readServerLog }: LeakScanSources) {
  const entries: Scanned[] = [];
  const pending: Promise<void>[] = [];
  const problems: string[] = [];
  let sealed = false;

  /** A response the page itself received. */
  async function scanResponse(response: Response) {
    const method = response.request().method();
    const url = response.url();
    const status = response.status();
    const { pathname } = new URL(url);
    /** Records a failed read, unless navigating or closing the page explains it. */
    const unread = (what: string, error: unknown) => {
      if ((what === "body" && BODY_MAY_BE_LOST.has(pathname)) || TARGET_CLOSED.test(String(error))) return;
      problems.push(`unread ${what}: ${method} ${pathname} ${status} ${error}`);
    };
    let headers: Record<string, string> = {};
    try {
      // Unlike `headers()`, this includes Set-Cookie and every value of a repeated header.
      headers = await response.allHeaders();
    } catch (error) {
      unread("headers", error);
      try {
        headers = response.headers();
      } catch (fallbackError) {
        unread("headers", fallbackError);
      }
    }
    let body = "";
    // Playwright exposes no body for a redirect.
    if (status < 300 || status >= 400) {
      try {
        body = (await response.body()).toString("utf8");
      } catch (error) {
        unread("body", error);
      }
    }
    entries.push({ method, url, status, headers, body });
  }

  /** Ignored once `violations` has started: nothing would await the scan or report what it found. */
  function fromPage(response: Response) {
    if (sealed) return;
    // Handled here because a skipped test never calls `violations`.
    pending.push(scanResponse(response).catch((error) => void problems.push(`unscanned response: ${error}`)));
  }

  /** A response fetched outside the page, which raises no `response` event. */
  async function fetched(method: "GET" | "POST", response: APIResponse) {
    entries.push({
      method,
      url: response.url(),
      status: response.status(),
      headers: response.headers(),
      body: await response.text(),
    });
    return response;
  }

  async function violations(): Promise<string[]> {
    sealed = true;
    await Promise.all(pending);
    const houseCodes = new Set([(await houseCode()).toUpperCase()]);
    for (const { method, url, status, body } of entries) {
      if (!revealsHouseCode(method, new URL(url).pathname, status) || !body) continue;
      const revealed = (JSON.parse(body) as { houseCode: string | null }).houseCode;
      if (revealed) houseCodes.add(revealed.toUpperCase());
    }
    const found = [...problems];
    if (entries.length === 0) found.push("no response was scanned");
    for (const { method, url, status, headers, body } of entries) {
      const { pathname } = new URL(url);
      const allow = {
        houseCode: revealsHouseCode(method, pathname, status),
        apiToken: createsApiToken(method, pathname, status),
      };
      const inHeaders = leaksIn(JSON.stringify(headers), { houseCodes });
      for (const label of [...inHeaders, ...leaksIn(body, { houseCodes, allow })]) {
        found.push(`${method} ${pathname} ${status}: ${label}`);
      }
    }
    const logFile = process.env.E2E_SERVER_LOG;
    if (!logFile) {
      found.push("E2E_SERVER_LOG is not set, so the server log was not scanned: name the file the server writes to");
      return found;
    }
    let log: string;
    try {
      // Only a log the server is still writing for this run is worth scanning.
      log = await readServerLog(logFile);
    } catch (error) {
      found.push(`the server log was not scanned: ${error}`);
      return found;
    }
    if (!log.includes("Ready in")) found.push("the server log has no startup line, so it was not captured");
    for (const label of leaksIn(log, { houseCodes })) found.push(`server log: ${label}`);
    return found;
  }

  return { fromPage, fetched, violations };
}
