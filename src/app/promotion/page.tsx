import type { Metadata } from "next";

import { PromotionDisplayShell } from "@/components/promotion/PromotionDisplayShell";
import { authenticatePage } from "@/modules/access/page-auth";
import type { RoutePolicy } from "@/modules/access/types";

export const dynamic = "force-dynamic";
export const metadata: Metadata = {
  title: "Home Bar — Promotion Mode",
  robots: { index: false, follow: false },
};

const policy = {
  allowedPrincipals: ["DISPLAY_SESSION"],
  isPromotionRoute: true,
  isCheckIn: false,
  failureMode: "promotion_pairing_screen",
} satisfies RoutePolicy;

/**
 * Carries no household data: the service worker's copy of this HTML outlives cache wipes and
 * revocation, so the only thing serialized is whether to start polling.
 */
export default async function PromotionPage() {
  const result = await authenticatePage(policy);
  // An outage or a limit decides nothing. Treating it as unpaired would wipe a good display's cache,
  // so the client polls instead and the deck route settles it.
  const initialPaired = result.ok || (result.response.status !== 401 && result.response.status !== 403);

  return (
    <main className="h-dvh w-screen cursor-none overflow-hidden bg-neutral-950 text-neutral-100 select-none">
      <PromotionDisplayShell initialPaired={initialPaired} />
    </main>
  );
}
