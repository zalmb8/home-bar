import { describe, expect, it } from "vitest";

import { toIdentity } from "@/modules/access/oidc";

const identity = (name: unknown, email = "guest@example.com") =>
  toIdentity({ sub: "1", name, email, email_verified: true });

describe("toIdentity display name", () => {
  it.each([
    "guest@example.com",
    "Guest@Example.COM",
    "  guest@example.com \n",
    "Guest <guest@example.com>",
    "user@sub.domain.co",
    `${"x".repeat(110)} user@example.com`,
  ])("replaces the email-like name %j", (name) => {
    expect(identity(name).displayName).toBe("Bar Guest");
  });

  it("replaces a name equal to the email claim even without a domain suffix", () => {
    expect(identity("Guest@Localhost", "guest@localhost").displayName).toBe("Bar Guest");
  });

  it.each(["Alex Rivera", "DJ @ Bar", "Zoë Müller-Đặng", "山田 太郎", "@alex"])("keeps %j", (name) => {
    expect(identity(name).displayName).toBe(name);
  });

  it("evaluates a very long non-matching name in linear time", () => {
    // Long enough that a quadratic scan would take seconds.
    const name = "a".repeat(100_000);
    const started = performance.now();
    expect(identity(name).displayName).toBe(name.slice(0, 120));
    expect(performance.now() - started).toBeLessThan(1000);
  });
});
