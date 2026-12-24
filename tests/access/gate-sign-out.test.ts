import type { ReactElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { GatePostButton } from "@/components/access/GateUnlockForm";

const { apiFetch, clearDrafts, assign } = vi.hoisted(() => ({
  apiFetch: vi.fn(),
  clearDrafts: vi.fn(),
  assign: vi.fn(),
}));

// There is no DOM here, so the component is called directly with inert hooks.
vi.mock("react", async (original) => ({
  ...(await original<typeof import("react")>()),
  useState: (initial: unknown) => [initial, () => {}],
}));
vi.mock("@/components/access/ui", async (original) => ({
  ...(await original<typeof import("@/components/access/ui")>()),
  useHydrated: () => true,
}));
vi.mock("@/components/access/api", async (original) => ({
  ...(await original<typeof import("@/components/access/api")>()),
  apiFetch,
}));
vi.mock("@/components/shell/AppHeader", () => ({ clearDrafts }));

async function click(path: string) {
  const view = GatePostButton({ path, label: "Go" }) as ReactElement<{ children: ReactElement[] }>;
  const button = view.props.children[0] as ReactElement<{ onClick: () => Promise<unknown> }>;
  await button.props.onClick();
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubGlobal("location", { assign });
});
afterEach(() => vi.unstubAllGlobals());

describe("gate POST button", () => {
  it.each([
    ["succeeds", { ok: true }],
    ["finds no session", { ok: false, status: 401, code: "UNAUTHORIZED" }],
  ])("wipes drafts before navigating when sign-out %s", async (_, result) => {
    apiFetch.mockResolvedValue(result);
    await click("/api/v1/auth/logout");
    expect(clearDrafts).toHaveBeenCalledOnce();
    expect(assign).toHaveBeenCalledWith("/gate");
    expect(clearDrafts.mock.invocationCallOrder[0]).toBeLessThan(assign.mock.invocationCallOrder[0]!);
  });

  it("keeps drafts when sign-out fails", async () => {
    apiFetch.mockResolvedValue({ ok: false, status: 503, code: "SERVICE_UNAVAILABLE", fields: [] });
    await click("/api/v1/auth/logout");
    expect(clearDrafts).not.toHaveBeenCalled();
    expect(assign).not.toHaveBeenCalled();
  });

  it("keeps drafts for other actions", async () => {
    apiFetch.mockResolvedValue({ ok: true });
    await click("/api/v1/promotion/displays/local-unpair");
    expect(assign).toHaveBeenCalledWith("/gate");
    expect(clearDrafts).not.toHaveBeenCalled();
  });
});
