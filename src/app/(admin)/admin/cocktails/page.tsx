import { AdminShell } from "@/components/access/admin-shell";
import { requireCoHostPage } from "@/components/access/cohost-page";
import { CocktailManager } from "@/components/catalog/admin/CocktailManager";
import { listCocktails, parseCocktailListQuery } from "@/modules/catalog/read-service";

export const dynamic = "force-dynamic";

async function readFirstPage() {
  try {
    return await listCocktails(parseCocktailListQuery(new URLSearchParams("makeableOnly=false&limit=50")));
  } catch {
    // Driver errors can carry connection details, so only the event is logged.
    console.error(JSON.stringify({ level: "error", event: "admin_cocktails_read_failed" }));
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
