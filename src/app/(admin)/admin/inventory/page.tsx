import { headers } from "next/headers";

import { AdminShell } from "@/components/access/admin-shell";
import { requireCoHostPage } from "@/components/access/cohost-page";
import { InventoryManager } from "@/components/catalog/admin/InventoryManager";
import { INGREDIENT_CATEGORIES } from "@/db/schema/catalog";
import { getRequestId } from "@/lib/http/errors";
import { logDbWarning } from "@/modules/access/rate-limit";
import { getInventoryHeaderCounts, listIngredients, parseIngredientListQuery } from "@/modules/catalog/read-service";

export const dynamic = "force-dynamic";

async function readFirstPage() {
  const requestId = getRequestId(new Request("http://page.invalid", { headers: await headers() }));
  try {
    const query = new URLSearchParams("includeBottles=true&limit=50&sort=category");
    const page = await listIngredients(parseIngredientListQuery(query));
    return { page, counts: await getInventoryHeaderCounts() };
  } catch (error) {
    // Driver errors can carry SQL and connection details, so no message is logged.
    logDbWarning("admin_inventory_read_failed", error, requestId);
    return undefined;
  }
}

export default async function InventoryPage() {
  // Authentication comes first: nothing is queried for anyone but a Co-Host.
  const initial = (await requireCoHostPage()) ? await readFirstPage() : undefined;
  return (
    <AdminShell title="Stock" ready={initial !== undefined}>
      {initial && <InventoryManager initial={initial.page} counts={initial.counts} categories={INGREDIENT_CATEGORIES} />}
    </AdminShell>
  );
}
