// Server-only guard shared by the Co-Host admin pages.
import { redirect } from "next/navigation";

import { authenticatePage } from "@/modules/access/page-auth";
import type { RoutePolicy } from "@/modules/access/types";

const policy = {
  allowedPrincipals: ["COHOST_BROWSER"],
  isCoHostOnly: true,
  isPromotionRoute: false,
  failureMode: "html_gate_redirect",
} satisfies RoutePolicy;

/**
 * False means authentication could not be decided, so the page must render no data.
 * A 401 is redirected to `/gate` by `authenticatePage`; a signed-in non-Co-Host goes to `/`.
 */
export async function requireCoHostPage(): Promise<boolean> {
  const result = await authenticatePage(policy);
  if (result.ok) return true;
  if (result.response.status === 503) return false;
  redirect("/");
}
