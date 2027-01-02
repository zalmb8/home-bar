import { afterEach, describe, expect, it, vi } from "vitest";

import { confirmRefusal } from "@/components/access/admin-refusal";
import type { Failure } from "@/components/catalog/admin/api";

const refusal: Failure = {
  ok: false,
  status: 403,
  code: "FORBIDDEN_COHOST_REQUIRED",
  message: "Co-Host required",
  details: {},
  retryAfterSeconds: null,
};

function session(status: number, body: unknown) {
  const fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify(body), { status }));
  vi.stubGlobal("fetch", fetch);
  return fetch;
}

afterEach(() => vi.unstubAllGlobals());

describe("confirmRefusal", () => {
  it("keeps the refusal once the signed-in user is no longer a Co-Host", async () => {
    const fetch = session(200, { user: { isCoHost: false } });
    await expect(confirmRefusal(refusal)).resolves.toEqual(refusal);
    expect(fetch).toHaveBeenCalledWith("/api/v1/auth/session", expect.anything());
  });

  it("reports an expired session when nobody is signed in", async () => {
    session(200, { user: null });
    await expect(confirmRefusal(refusal)).resolves.toMatchObject({ status: 401, code: "UNAUTHORIZED" });
  });

  it("reports a retryable failure while the session still names a Co-Host", async () => {
    session(200, { user: { isCoHost: true } });
    await expect(confirmRefusal(refusal)).resolves.toMatchObject({ status: 503, code: "SERVICE_UNAVAILABLE" });
  });

  it.each([429, 500, 503])("reports a retryable failure when the session check answers %i", async (status) => {
    session(status, { error: { code: "SERVICE_UNAVAILABLE" } });
    await expect(confirmRefusal(refusal)).resolves.toMatchObject({ status: 503, code: "SERVICE_UNAVAILABLE" });
  });

  it("reports a retryable failure when the session check cannot be reached", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("offline")));
    await expect(confirmRefusal(refusal)).resolves.toMatchObject({ status: 503, code: "SERVICE_UNAVAILABLE" });
  });
});
