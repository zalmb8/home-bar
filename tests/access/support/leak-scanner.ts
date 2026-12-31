// VER-002 shared audit (NFR-001, NFR-004, ADR-004): zero secret or email leakage and the global
// privacy headers. Suites feed it every response and log line, then call `assertClean` after each test.
import { format } from "node:util";

import { expect, vi } from "vitest";

import { getDb, type DbExecutor } from "@/db";
import { guestAccessPolicy, idempotencyKeys } from "@/db/schema/access";
import { decryptHouseCode } from "@/modules/access/crypto";
import { getUserProfilesForExport } from "@/modules/access/projections";
import { createsApiToken, leaksIn, revealsHouseCode, type LeakRules } from "./leak-patterns";

export interface ExposedRequest {
  method: string;
  url: string;
}

interface Captured {
  method: string;
  path: string;
  status: number;
  headers: Headers;
  body: string;
  synthetic: boolean;
}

export function createLeakAudit() {
  const responses: Captured[] = [];
  const logs: string[] = [];
  const secrets = new Map<string, string>();
  const houseCodes = new Set<string>();
  let capturedCount = 0;

  /** Records an exact value that must never leave the server. */
  function forbid(label: string, value: string) {
    secrets.set(value, label);
  }

  /** Records a plaintext House Code: allowed only in the deliberate reveal and rotate responses. */
  function houseCode(value: string) {
    houseCodes.add(value.toUpperCase());
  }

  /** Spies on every console method; returns the captured lines for the suite's own assertions. */
  function captureConsole(): string[] {
    for (const method of ["log", "info", "warn", "error", "debug"] as const) {
      vi.spyOn(console, method).mockImplementation((...args: unknown[]) => void logs.push(format(...args)));
    }
    return logs;
  }

  /**
   * `synthetic` marks a success response a test-only handler built itself: it is scanned for leaks,
   * but its headers prove nothing about the app.
   */
  async function capture<R extends Response>(request: ExposedRequest, response: R, synthetic = false): Promise<R> {
    // A consumed body cannot be scanned, and passing it as empty would hide that.
    if (response.bodyUsed) throw new Error("capture the response before reading its body");
    const body = await response.clone().text();
    capturedCount += 1;
    responses.push({
      method: request.method,
      path: new URL(request.url).pathname,
      status: response.status,
      headers: new Headers(response.headers),
      body,
      synthetic,
    });
    return response;
  }

  const scan = (text: string, allow?: LeakRules["allow"]) => leaksIn(text, { secrets, houseCodes, allow });

  /** `undefined` for a body that is not JSON; the caller reports it against its route. */
  function parseJson(body: string): { houseCode?: string | null; error?: { requestId?: string } } | undefined {
    try {
      return JSON.parse(body) ?? undefined;
    } catch {
      return undefined;
    }
  }

  function headerViolations({ method, path, status, headers, body }: Captured): string[] {
    const where = `${method} ${path} ${status}`;
    const problems: string[] = [];
    const expectHeader = (name: string, ok: (value: string) => boolean) => {
      const value = headers.get(name) ?? "";
      if (!ok(value)) problems.push(`${where}: ${name} is ${JSON.stringify(value)}`);
    };
    expectHeader("x-robots-tag", (value) => value === "noindex, nofollow");
    expectHeader("x-request-id", (value) => value.startsWith("req_"));
    const isApi = path.startsWith("/api/v1/") && status !== 303 && !headers.get("content-type")?.startsWith("text/html");
    const cacheable = path === "/api/v1/openapi.json" && status === 200;
    // Gated media is the other exception: delivered bytes and their revalidations are privately cacheable.
    const media = path.startsWith("/api/v1/media/") && (status === 200 || status === 304);
    const cacheControl = media ? `private, max-age=${path.startsWith("/api/v1/media/gate-preview/") ? 60 : 900}, must-revalidate` : cacheable ? "private, no-cache" : "no-store";
    expectHeader("cache-control", (value) => value === cacheControl);
    if (isApi) {
      expectHeader("vary", (value) => value === (media ? "Cookie, Authorization" : "Authorization, Cookie"));
      if (status >= 400) {
        const requestId = parseJson(body)?.error?.requestId;
        if (requestId === undefined) problems.push(`${where}: the error body is not a JSON error envelope`);
        else expectHeader("x-request-id", (value) => value === requestId);
      }
    }
    return problems;
  }

  /** Every violation in what was captured since the last call, and in the database's stored copies. */
  async function violations(db: DbExecutor = getDb()): Promise<string[]> {
    // Taken first, so a failure here cannot leave entries behind to fail every later test.
    const batch = responses.splice(0);
    const lines = logs.splice(0);
    const found: string[] = [];
    const [policy] = await db.select().from(guestAccessPolicy);
    if (policy) {
      try {
        houseCode(decryptHouseCode(policy.houseCodeCiphertext, policy.houseCodeNonce));
      } catch {
        // Suites that seed a placeholder ciphertext have no House Code to look for.
      }
    }
    // Harvest revealed codes first, so a code that was since rotated away is still searched for.
    const reveal = (entry: Captured) => revealsHouseCode(entry.method, entry.path, entry.status);
    for (const entry of batch.filter(reveal)) {
      const revealed = parseJson(entry.body);
      if (!revealed) found.push(`${entry.method} ${entry.path} ${entry.status}: the body is not JSON`);
      else if (revealed.houseCode) houseCode(revealed.houseCode);
    }

    for (const entry of batch) {
      const headers = [...entry.headers].map(([name, value]) => `${name}: ${value}`).join("\n");
      const allow = { houseCode: reveal(entry), apiToken: createsApiToken(entry.method, entry.path, entry.status) };
      for (const label of [...scan(headers), ...scan(entry.body, allow)]) {
        found.push(`${entry.method} ${entry.path} ${entry.status}: ${label}`);
      }
      if (!entry.synthetic) found.push(...headerViolations(entry));
    }
    for (const line of lines) for (const label of scan(line)) found.push(`log line: ${label}`);
    for (const row of await db.select().from(idempotencyKeys)) {
      for (const label of scan(JSON.stringify(row.responseBody))) found.push(`idempotency_keys: ${label}`);
    }
    for (const label of scan(JSON.stringify(await getUserProfilesForExport(db)))) {
      found.push(`user export: ${label}`);
    }
    return found;
  }

  async function assertClean(db?: DbExecutor): Promise<void> {
    expect(await violations(db)).toEqual([]);
  }

  /** Responses scanned over the audit's life; a route suite asserts it is not zero. */
  const captured = () => capturedCount;

  return { forbid, houseCode, captureConsole, capture, captured, violations, assertClean, logs };
}
