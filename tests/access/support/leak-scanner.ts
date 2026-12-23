// VER-002 shared audit (NFR-001, NFR-004, ADR-004): zero secret or email leakage and the global
// privacy headers. Suites feed it every response and log line, then call `assertClean` after each test.
import { format } from "node:util";

import { expect, vi } from "vitest";

import { getDb, type DbExecutor } from "@/db";
import { guestAccessPolicy, idempotencyKeys } from "@/db/schema/access";
import { decryptHouseCode } from "@/modules/access/crypto";
import { getUserProfilesForExport } from "@/modules/access/projections";

const PATTERNS: [string, RegExp][] = [
  ["email address", /[A-Za-z0-9._+-]+(?:@|%40)[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/],
  ["raw API Token", /hb_tok_[0-9A-Za-z]{8}_[A-Za-z0-9_-]{43}/],
  // ID tokens are JWTs; none of the app's own tokens are.
  ["JWT", /eyJ[\w-]{5,}\.eyJ[\w-]{2,}\./],
  ["Google access token", /ya29\.[\w-]+/],
  ["Google refresh token", /1\/\/[\w-]{10,}/],
];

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
    const body = response.bodyUsed ? "" : await response.clone().text();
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

  function leaksIn(text: string, allow: { houseCode?: boolean; apiToken?: boolean } = {}): string[] {
    const found = PATTERNS.filter(([label]) => !(allow.apiToken && label === "raw API Token"))
      .filter(([, pattern]) => pattern.test(text))
      .map(([label]) => label);
    for (const [value, label] of secrets) if (text.includes(value)) found.push(label);
    if (!allow.houseCode) {
      const upper = text.toUpperCase();
      for (const code of houseCodes) if (upper.includes(code)) found.push("plaintext House Code");
    }
    return found;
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
    expectHeader("cache-control", (value) => value === (cacheable ? "private, no-cache" : "no-store"));
    if (isApi) {
      expectHeader("vary", (value) => value === "Authorization, Cookie");
      if (status >= 400) {
        const requestId = (JSON.parse(body) as { error: { requestId: string } }).error.requestId;
        expectHeader("x-request-id", (value) => value === requestId);
      }
    }
    return problems;
  }

  /** Every violation in what was captured since the last call, and in the database's stored copies. */
  async function violations(db: DbExecutor = getDb()): Promise<string[]> {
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
    const reveal = (entry: Captured) => entry.path === "/api/v1/access/house-code" && entry.status === 200;
    for (const entry of responses.filter(reveal)) {
      const { houseCode: revealed } = JSON.parse(entry.body) as { houseCode?: string | null };
      if (revealed) houseCode(revealed);
    }

    for (const entry of responses) {
      const headers = [...entry.headers].map(([name, value]) => `${name}: ${value}`).join("\n");
      const allow = {
        houseCode: reveal(entry),
        apiToken: entry.method === "POST" && entry.path === "/api/v1/tokens" && entry.status === 201,
      };
      for (const label of [...leaksIn(headers), ...leaksIn(entry.body, allow)]) {
        found.push(`${entry.method} ${entry.path} ${entry.status}: ${label}`);
      }
      if (!entry.synthetic) found.push(...headerViolations(entry));
    }
    for (const line of logs) for (const label of leaksIn(line)) found.push(`log line: ${label}`);
    for (const row of await db.select().from(idempotencyKeys)) {
      for (const label of leaksIn(JSON.stringify(row.responseBody))) found.push(`idempotency_keys: ${label}`);
    }
    for (const label of leaksIn(JSON.stringify(await getUserProfilesForExport(db)))) {
      found.push(`user export: ${label}`);
    }
    responses.length = 0;
    logs.length = 0;
    return found;
  }

  async function assertClean(db?: DbExecutor): Promise<void> {
    expect(await violations(db)).toEqual([]);
  }

  return { forbid, houseCode, captureConsole, capture, violations, assertClean, logs };
}
