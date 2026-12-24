import { AdminShell } from "@/components/access/admin-shell";
import { requireCoHostPage } from "@/components/access/cohost-page";
import { InventoryManager } from "@/components/catalog/admin/InventoryManager";
import { INGREDIENT_CATEGORIES } from "@/db/schema/catalog";
import { listIngredients, parseIngredientListQuery } from "@/modules/catalog/read-service";

export const dynamic = "force-dynamic";

async function readFirstPage() {
  try {
    return await listIngredients(parseIngredientListQuery(new URLSearchParams("includeBottles=true&limit=50")));
  } catch {
    // Driver errors can carry connection details, so only the event is logged.
    console.error(JSON.stringify({ level: "error", event: "admin_inventory_read_failed" }));
    return undefined;
  }
}

export default async function InventoryPage() {
  // Authentication comes first: nothing is queried for anyone but a Co-Host.
  const initial = (await requireCoHostPage()) ? await readFirstPage() : undefined;
  return (
    <AdminShell title="Inventory" ready={initial !== undefined}>
      {initial && <InventoryManager initial={initial} categories={INGREDIENT_CATEGORIES} />}
    </AdminShell>
  );
}
