// Issue #172: what the sweep of a forced-quit run's leftovers removes and keeps. The database side
// against real PostgreSQL is in e2e-stale-cleanup.integration.test.ts.
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { sweepStaleDatabases, sweepStaleDirectories, sweepStaleLeftovers } from "../support/e2e-stale-cleanup";

const HOUR_MS = 3_600_000;

describe("sweepStaleDirectories", () => {
  let base: string;
  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), "home-bar-sweeptest-"));
  });
  afterEach(() => {
    rmSync(base, { recursive: true, force: true });
  });

  function age(name: string, hours: number) {
    const then = new Date(Date.now() - hours * HOUR_MS);
    utimesSync(join(base, name), then, then);
  }

  function dir(name: string, hours: number) {
    mkdirSync(join(base, name));
    writeFileSync(join(base, name, "server.log"), "x");
    age(name, hours);
  }

  it("removes only stale run directories", () => {
    dir("home-bar-e2e-old", 25);
    dir("home-bar-e2e-new", 23);
    dir("home-bar-other-old", 25);
    dir("x-home-bar-e2e-old", 25);
    writeFileSync(join(base, "home-bar-e2e-file"), "x");
    age("home-bar-e2e-file", 25);

    expect(sweepStaleDirectories({ tmpDir: base })).toEqual(["home-bar-e2e-old"]);
    expect(existsSync(join(base, "home-bar-e2e-old"))).toBe(false);
    for (const kept of ["home-bar-e2e-new", "home-bar-other-old", "x-home-bar-e2e-old", "home-bar-e2e-file"]) {
      expect(existsSync(join(base, kept))).toBe(true);
    }
  });

  it("never follows a symlink", () => {
    dir("target", 25);
    symlinkSync(join(base, "target"), join(base, "home-bar-e2e-link"));
    dir("home-bar-e2e-holder", 0);
    symlinkSync(join(base, "target"), join(base, "home-bar-e2e-holder", "inner"));
    age("home-bar-e2e-holder", 25);

    expect(sweepStaleDirectories({ tmpDir: base })).toEqual(["home-bar-e2e-holder"]);
    expect(existsSync(join(base, "home-bar-e2e-link"))).toBe(true);
    expect(existsSync(join(base, "target", "server.log"))).toBe(true);
  });

  it("warns, and does not throw, when the temporary directory cannot be listed", () => {
    const warn = vi.fn();
    expect(sweepStaleDirectories({ tmpDir: join(base, "missing"), warn })).toEqual([]);
    expect(warn).toHaveBeenCalledOnce();
  });
});

describe("sweepStaleDatabases", () => {
  const now = Date.parse("2030-01-02T12:00:00Z");
  const row = (name: string, comment: string | null) => ({ oid: "1", name, comment });

  /** A server that refuses pg_stat_file, as it does a user who is not allowed to read its files. */
  function client(rows: Record<string, unknown>[], failDrop?: string) {
    const statements: string[] = [];
    return {
      statements,
      async query(text: string) {
        if (text.includes("pg_stat_file")) throw new Error("permission denied");
        if (text.startsWith("DROP")) {
          statements.push(text);
          if (failDrop && text.endsWith(failDrop)) throw new Error("being accessed by other users");
          return { rows: [] };
        }
        return { rows };
      },
    };
  }

  it("falls back to the comment's timestamp, and keeps a database of unknown age", async () => {
    const server = client([
      row("homebar_e2etpl_old", "created 2030-01-01T11:00:00Z"),
      row("homebar_e2etpl_new", "2030-01-01T13:00:00Z"),
      row("homebar_e2etpl_unknown", null),
      row("homebar_e2etpl_garbled", "2030-99-99T99:99Z"),
      row('homebar_e2etpl_"odd', "2000-01-01T00:00:00Z"),
    ]);
    expect(await sweepStaleDatabases(server, { now })).toEqual(["homebar_e2etpl_old"]);
    expect(server.statements).toEqual(["DROP DATABASE IF EXISTS homebar_e2etpl_old"]);
  });

  it("warns and goes on when a drop fails", async () => {
    const warn = vi.fn();
    const stamp = "2030-01-01T00:00:00Z";
    const server = client(
      [row("homebar_e2e_w0_a", stamp), row("homebar_e2e_w1_b", stamp)],
      "homebar_e2e_w0_a",
    );
    expect(await sweepStaleDatabases(server, { now, warn })).toEqual(["homebar_e2e_w1_b"]);
    expect(warn).toHaveBeenCalledOnce();
  });

  it("never fails the run when the server cannot be reached", async () => {
    const warn = vi.fn();
    const tmpDir = mkdtempSync(join(tmpdir(), "home-bar-sweeptest-"));
    try {
      await sweepStaleLeftovers("postgresql://user:pass@127.0.0.1:1/homebar_test", { tmpDir, warn });
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
    expect(warn).toHaveBeenCalledOnce();
  });
});
