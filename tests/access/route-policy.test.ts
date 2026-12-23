// #38 SEC-N2: the compile-time half of the API Token scope requirement (checked by `npm run typecheck`).
import { describe, expect, it } from "vitest";

import type { RoutePolicy } from "@/modules/access/types";

const base = { isPromotionRoute: false, failureMode: "api_json" } as const;

describe("RoutePolicy", () => {
  it("requires a scope whenever API_TOKEN is allowed", () => {
    // @ts-expect-error requiredApiTokenScope is missing
    const unscoped: RoutePolicy = { ...base, allowedPrincipals: ["COHOST_BROWSER", "API_TOKEN"] };
    const scoped = { ...base, allowedPrincipals: ["API_TOKEN"], requiredApiTokenScope: "read" } satisfies RoutePolicy;
    const browser = { ...base, allowedPrincipals: ["COHOST_BROWSER"] } satisfies RoutePolicy;
    expect([unscoped, scoped, browser]).toHaveLength(3);
  });
});
