import { headers } from "next/headers";

import { AdminShell } from "@/components/access/admin-shell";
import { requireCoHostPage } from "@/components/access/cohost-page";
import { CocktailManager } from "@/components/catalog/admin/CocktailManager";
import { getRequestId } from "@/lib/http/errors";
import { logDbWarning } from "@/modules/access/rate-limit";
import { getCatalogFeatureSettings } from "@/modules/catalog/feature-service";
import { listCocktails, parseCocktailListQuery } from "@/modules/catalog/read-service";

export const dynamic = "force-dynamic";

async function readPage() {
  const requestId = getRequestId(new Request("http://page.invalid", { headers: await headers() }));
  // Driver errors can carry SQL and connection details, so no message is logged.
  const failed = (event: string) => (error: unknown) => {
    logDbWarning(event, error, requestId);
    return undefined;
  };
  const query = parseCocktailListQuery(new URLSearchParams("makeableOnly=false&limit=50"));
  const initial = await listCocktails(query, undefined, requestId).catch(failed("admin_cocktails_read_failed"));
  // A failure here leaves the list usable; the browser asks again.
  const feature = initial && (await getCatalogFeatureSettings(requestId).catch(failed("admin_catalog_feature_read_failed")));
  return { initial, feature };
}

export default async function CocktailsPage() {
  // Authentication comes first: nothing is queried for anyone but a Co-Host.
  const { initial, feature } = (await requireCoHostPage()) ? await readPage() : {};
  return (
    <AdminShell title="Cocktails" ready={initial !== undefined}>
      {initial && <CocktailManager initial={initial} initialFeature={feature} />}
    </AdminShell>
  );
}
