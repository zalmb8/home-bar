// STR-033: what `/promotion` serializes for each authentication outcome.
import { describe, expect, it, vi } from "vitest";

import PromotionPage from "@/app/promotion/page";
import { authenticatePage } from "@/modules/access/page-auth";
import type { AuthResult } from "@/modules/access/types";

vi.mock("@/modules/access/page-auth", () => ({ authenticatePage: vi.fn() }));

const refused = (status: number) => ({ ok: false, response: new Response(null, { status }) }) as AuthResult;

async function initialPaired(result: AuthResult): Promise<unknown> {
  vi.mocked(authenticatePage).mockResolvedValueOnce(result);
  const main = await PromotionPage();
  return main.props.children.props;
}

describe("the Promotion Display page", () => {
  it.each([
    ["a verified display", { ok: true } as AuthResult, true],
    ["an outage (503)", refused(503), true],
    ["no credential (401)", refused(401), false],
    ["a caller that is not a display (403)", refused(403), false],
  ])("passes initialPaired for %s", async (_label, result, expected) => {
    expect(await initialPaired(result)).toEqual({ initialPaired: expected });
  });
});
