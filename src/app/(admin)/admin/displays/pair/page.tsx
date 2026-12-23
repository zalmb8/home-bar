// The QR deep link shown on an unpaired TV. It only forwards: approval needs a tap on the next page.
import { redirect } from "next/navigation";

import { formatPairingCode, signInHref } from "@/components/access/format";
import { authenticatePage } from "@/modules/access/page-auth";
import type { RoutePolicy } from "@/modules/access/types";

const policy = {
  allowedPrincipals: ["COHOST_BROWSER"],
  isCoHostOnly: true,
  isPromotionRoute: false,
  failureMode: "api_json",
} satisfies RoutePolicy;

type SearchParams = Promise<Record<string, string | string[] | undefined>>;

export default async function PairPage({ searchParams }: { searchParams: SearchParams }) {
  const result = await authenticatePage(policy);
  const code = formatPairingCode((await searchParams).code);
  const query = code ? `?code=${encodeURIComponent(code)}` : "";

  if (result.ok) redirect(`/admin/displays${query}`);
  if (result.response.status === 401) redirect(signInHref(`/admin/displays/pair${query}`));
  if (result.response.status === 403) redirect("/");
  return (
    <main className="px-4 py-8 text-center">
      <p role="alert">The service is temporarily unavailable. Please try again shortly.</p>
    </main>
  );
}
