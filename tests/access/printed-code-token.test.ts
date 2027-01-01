// #396: the printed guest code token. It has no time limits, so its shape and MAC carry everything.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

import { resetEnvForTest } from "@/env";
import * as crypto from "@/modules/access/crypto";

const ID = "01930000-0000-7000-8000-0000000000a1";
const anything = z.unknown();

beforeEach(() => {
  const values = {
    DATABASE_URL: "postgresql://homebar:homebar@127.0.0.1:5433/unused_test",
    APP_ENV: "test",
    APP_ORIGIN: "http://127.0.0.1:3000",
    APP_SIGNING_SECRET: "44".repeat(32),
    GOOGLE_CLIENT_ID: "test-client",
    GOOGLE_CLIENT_SECRET: "test-secret",
    COHOST_ALLOWLIST: "cohost@example.com",
  };
  for (const [name, value] of Object.entries(values)) vi.stubEnv(name, value);
  resetEnvForTest();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  resetEnvForTest();
});

const sign = (ep = 3) => crypto.signPrintedCodeToken({ id: ID, ep });
const signRaw = (payload: object) => crypto.signCompactToken("pq1", payload, "printed-code");

describe("printed code token", () => {
  it("is the same for the same code, and carries only v, id and ep", () => {
    const token = sign();
    expect(sign()).toBe(token);
    expect(token).toMatch(/^pq1\.[\w-]+\.[\w-]{43}$/);
    expect(JSON.parse(Buffer.from(token.split(".")[1]!, "base64url").toString())).toEqual({ v: 1, id: ID, ep: 3 });
    expect(crypto.verifyPrintedCodeToken(token, 3)).toEqual({ valid: true, payload: { v: 1, id: ID, ep: 3 } });
    expect(sign(4)).not.toBe(token);
  });

  it("stays valid with a clock more than a year ahead", () => {
    const token = sign();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 400 * 86_400_000);
    expect(crypto.verifyPrintedCodeToken(token, 3).valid).toBe(true);
  });

  it("reports an authentic token from another epoch", () => {
    expect(crypto.verifyPrintedCodeToken(sign(), 4)).toMatchObject({ valid: false, reason: "epoch_mismatch" });
  });

  it("rejects tampering, another prefix and another purpose", () => {
    const [prefix, body, mac] = sign().split(".") as [string, string, string];
    const other = Buffer.from(JSON.stringify({ v: 1, id: ID, ep: 4 })).toString("base64url");
    const forged = [
      `${prefix}.${other}.${mac}`,
      `${prefix}.${body}.${mac.startsWith("A") ? "B" : "A"}${mac.slice(1)}`,
      `gp1.${body}.${mac}`,
      crypto.signCompactToken("inv1", { v: 1, id: ID, ep: 3 }, "printed-code"),
      crypto.signCompactToken("pq1", { v: 1, id: ID, ep: 3 }, "invite-link"),
      `${prefix}.${body}`,
      "",
    ];
    for (const token of forged) {
      expect(crypto.verifyPrintedCodeToken(token, 3)).toEqual({ valid: false, reason: "invalid_signature" });
    }
  });

  it("rejects an authentic token with the wrong shape", () => {
    const good = { v: 1, id: ID, ep: 3 };
    const bad = [
      { ...good, v: 2 },
      { ...good, extra: true },
      { ...good, exp: 4_000_000_000 },
      { ...good, id: "not-a-uuid" },
      { ...good, ep: 0 },
      { v: 1, ep: 3 },
    ];
    for (const payload of bad) {
      expect(crypto.verifyPrintedCodeToken(signRaw(payload), 3)).toEqual({ valid: false, reason: "invalid_payload" });
    }
    expect(crypto.verifyCompactToken(signRaw(good), "pq1", "printed-code", anything).valid).toBe(true);
  });
});
