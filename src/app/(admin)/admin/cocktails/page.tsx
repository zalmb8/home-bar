import { headers } from "next/headers";

import { AdminShell } from "@/components/access/admin-shell";
import { requireCoHostPage } from "@/components/access/cohost-page";
import { CocktailManager } from "@/components/catalog/admin/CocktailManager";
import { getRequestId } from "@/lib/http/errors";
import { logDbWarning } from "@/modules/access/rate-limit";
import { listCocktails, parseCocktailListQuery } from "@/modules/catalog/read-service";

export const dynamic = "force-dynamic";

async function readFirstPage() {
  const requestId = getRequestId(new Request("http://page.invalid", { headers: await headers() }));
  try {
    const query = parseCocktailListQuery(new URLSearchParams("makeableOnly=false&limit=50"));
    return await listCocktails(query, undefined, requestId);
  } catch (error) {
    // Driver errors can carry SQL and connection details, so no message is logged.
    logDbWarning("admin_cocktails_read_failed", error, requestId);
    return undefined;
  }
}

export default async function CocktailsPage() {
  // Authentication comes first: nothing is queried for anyone but a Co-Host.
  const initial = (await requireCoHostPage()) ? await readFirstPage() : undefined;
  return (
    <AdminShell title="Cocktails" ready={initial !== undefined}>
      {initial && <CocktailManager initial={initial} />}
    </AdminShell>
  );
}
