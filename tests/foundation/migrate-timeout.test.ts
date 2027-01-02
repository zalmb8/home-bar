// #27: no override may disable the pre-deploy migrator's timeouts. The real PostgreSQL proof that the
// parsed value reaches the session is in migrate-script.integration.test.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { parseMigrateTimeoutMs } from "../../scripts/migrate";

const NAME = "MIGRATE_LOCK_TIMEOUT_MS";

let errors: ReturnType<typeof vi.fn<(...args: unknown[]) => void>>;

beforeEach(() => {
  errors = vi.fn<(...args: unknown[]) => void>();
  vi.spyOn(console, "error").mockImplementation(errors);
});

afterEach(() => {
  vi.restoreAllMocks();
});

const rejected = [[`migrate: ignoring invalid ${NAME}; using 15000`]];

describe("parseMigrateTimeoutMs", () => {
  it.each([
    ["unset", undefined, 15_000, []],
    ["empty", "", 15_000, []],
    ["zero", "0", 15_000, rejected],
    ["negative", "-1", 15_000, rejected],
    ["not a number", "500ms", 15_000, rejected],
    ["above the ceiling", "3600000", 15_000, rejected],
    ["just above the ceiling", "60001", 15_000, rejected],
    ["at the ceiling", "60000", 60_000, []],
    ["valid", "2000", 2_000, []],
  ])("keeps the timeout bounded when the override is %s", (_case, override, expected, warnings) => {
    expect(parseMigrateTimeoutMs(NAME, 15_000, { [NAME]: override } as unknown as NodeJS.ProcessEnv)).toBe(expected);
    expect(errors.mock.calls).toEqual(warnings);
  });

  it("names a rejected connection timeout override without echoing its value", () => {
    const env = { MIGRATE_CONNECTION_TIMEOUT_MS: "hunter2" } as unknown as NodeJS.ProcessEnv;
    expect(parseMigrateTimeoutMs("MIGRATE_CONNECTION_TIMEOUT_MS", 10_000, env)).toBe(10_000);
    expect(errors.mock.calls).toEqual([["migrate: ignoring invalid MIGRATE_CONNECTION_TIMEOUT_MS; using 10000"]]);
  });
});
