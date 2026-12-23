import { cookies } from "next/headers";

import { AdminShell } from "@/components/access/admin-shell";
import { requireCoHostPage } from "@/components/access/cohost-page";
import { DisplaysManager } from "@/components/access/DisplaysManager";
import { formatPairingCode } from "@/components/access/format";
import { COOKIE_DISPLAY } from "@/lib/http/cookies";

type SearchParams = Promise<Record<string, string | string[] | undefined>>;

export default async function DisplaysPage({ searchParams }: { searchParams: SearchParams }) {
  const ready = await requireCoHostPage();
  const code = formatPairingCode((await searchParams).code);
  const canUnpair = (await cookies()).has(COOKIE_DISPLAY);
  return (
    <AdminShell title="Paired Displays" ready={ready}>
      {ready && <DisplaysManager key={code} initialCode={code} canUnpair={canUnpair} />}
    </AdminShell>
  );
}
