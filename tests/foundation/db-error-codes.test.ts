// #18: errors pg raises on the client side carry no `.code`, so logs name them with a fixed label.
import { afterEach, describe, expect, it, vi } from "vitest";

import { toErrorResponse } from "@/lib/http/errors";
import { logDbWarning } from "@/modules/access/rate-limit";

const LABELS = [
  ["Query read timeout", "PG_QUERY_READ_TIMEOUT"],
  ["timeout exceeded when trying to connect", "PG_POOL_CONNECT_TIMEOUT"],
  ["Connection terminated due to connection timeout", "PG_CONNECT_TIMEOUT"],
  ["Connection terminated unexpectedly", "PG_CONNECTION_TERMINATED"],
  ["Connection terminated", "PG_CONNECTION_TERMINATED"],
  ["Client has encountered a connection error and is not queryable", "PG_NOT_QUERYABLE"],
] as const;

afterEach(() => vi.restoreAllMocks());

const warned = (error: unknown) => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  logDbWarning("event", error);
  return JSON.parse(warn.mock.calls[0]![0] as string) as { code: string | null };
};

describe("pg client-side error labels", () => {
  it.each(LABELS)("labels %j as %s, bare or wrapped by Drizzle", (message, label) => {
    expect(warned(new Error(message)).code).toBe(label);
    vi.restoreAllMocks();
    expect(warned(new Error("Failed query: SELECT secret", { cause: new Error(message) })).code).toBe(label);
  });

  it.each(LABELS)("adds the label for %j to the unhandled error log without the message", (message, label) => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    toErrorResponse(new Error("Failed query: SELECT secret", { cause: new Error(message) }), "req_1");
    const logged = log.mock.calls.flat().join("\n");
    expect(logged).toContain(` code=${label} `);
    expect(logged).not.toContain("SELECT secret");
    expect(logged).not.toContain(message);
  });

  it("prefers a real code and labels only exact messages", () => {
    const coded = Object.assign(new Error("Query read timeout"), { code: "57014" });
    expect(warned(coded).code).toBe("57014");
    vi.restoreAllMocks();
    expect(warned(new Error("Query read timeout for a@b.com")).code).toBeNull();
  });
});
