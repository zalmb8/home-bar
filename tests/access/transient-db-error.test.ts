import { describe, expect, it } from "vitest";

import { isTransientDbError } from "@/modules/access/access-service";

const deadlock = () => Object.assign(new Error("deadlock detected"), { code: "40P01" });

describe("isTransientDbError", () => {
  it("treats a deadlock as transient, bare or wrapped by Drizzle", () => {
    expect(isTransientDbError(deadlock())).toBe(true);
    expect(isTransientDbError(new Error("Failed query", { cause: deadlock() }))).toBe(true);
  });

  it("treats pg's unusable-connection error as transient, bare or wrapped by Drizzle", () => {
    const unusable = () => new Error("Client has encountered a connection error and is not queryable");
    expect(isTransientDbError(unusable())).toBe(true);
    expect(isTransientDbError(new Error("Failed query: rollback", { cause: unusable() }))).toBe(true);
  });

  it.each(["25P03", "EAI_AGAIN", "EHOSTUNREACH", "ENETUNREACH"])("treats %s as transient, bare or wrapped by Drizzle", (code) => {
    const failed = () => Object.assign(new Error(`connect ${code}`), { code });
    expect(isTransientDbError(failed())).toBe(true);
    expect(isTransientDbError(new Error("Failed query", { cause: failed() }))).toBe(true);
  });
});
