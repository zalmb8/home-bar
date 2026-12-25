// #38 SEC-N4: the client address used in every per-IP rate-limit key.
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { resetEnvForTest } from "@/env";
import { extractClientIp } from "@/modules/access/rate-limit";

const ENV = {
  NODE_ENV: "test",
  APP_ENV: "test",
  APP_ORIGIN: "http://127.0.0.1:3000",
  DATABASE_URL: "postgresql://unused:unused@127.0.0.1:1/unused_test",
  APP_SIGNING_SECRET: "client-ip-test-signing-secret-0123456789abcdef",
  GOOGLE_CLIENT_ID: "test-client",
  GOOGLE_CLIENT_SECRET: "test-secret",
  TRUSTED_PROXY_IP_HEADER: "x-forwarded-for",
};

beforeAll(() => {
  for (const [name, value] of Object.entries(ENV)) vi.stubEnv(name, value);
  resetEnvForTest();
});
afterAll(() => {
  vi.unstubAllEnvs();
  resetEnvForTest();
});

const keyOf = (ip: string) => extractClientIp(new Headers({ "x-forwarded-for": ip }));

describe("extractClientIp", () => {
  it.each([
    ["2001:db8:1:2:3:4:5:6", "2001:db8:1:2::/64"],
    ["2001:db8:1:2::ffff", "2001:db8:1:2::/64"],
    ["2001:0DB8:0001:0002:0000::1", "2001:db8:1:2::/64"],
    ["2001:db8::1", "2001:db8:0:0::/64"],
    ["2001:db8:0:0:1::1", "2001:db8:0:0::/64"],
    ["2001::1:2:3:4:5", "2001:0:0:1::/64"],
    ["1:2:3:4:5:6:7::", "1:2:3:4::/64"],
    ["::1", "0:0:0:0::/64"],
    ["::", "0:0:0:0::/64"],
    ["fe80::1%eth0", "fe80:0:0:0::/64"],
  ])("keys IPv6 %s by its /64", (ip, key) => {
    expect(keyOf(ip)).toBe(key);
  });

  it.each(["::ffff:203.0.113.7", "::FFFF:cb00:7107", "0:0:0:0:0:ffff:203.0.113.7"])(
    "treats IPv4-mapped %s as its own IPv4 address",
    (ip) => {
      expect(keyOf(ip)).toBe("203.0.113.7");
    },
  );

  it("leaves IPv4 and unrecognised values exact", () => {
    expect(keyOf("1.1.1.1, 203.0.113.7")).toBe("203.0.113.7");
    expect(keyOf("203.0.113.8")).toBe("203.0.113.8");
    expect(keyOf("not-an-ip")).toBe("not-an-ip");
    expect(keyOf("z".repeat(65))).toMatch(/^[0-9a-f]{64}$/);
  });
});
