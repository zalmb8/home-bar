import { eq } from "drizzle-orm";

import { AdminShell } from "@/components/access/admin-shell";
import { requireCoHostPage } from "@/components/access/cohost-page";
import { GuestAccessManager } from "@/components/access/GuestAccessManager";
import { getDb } from "@/db";
import { guestAccessPolicy } from "@/db/schema/access";
import { toIsoUtcSeconds } from "@/lib/http/headers";

/** An explicit column list: the House Code, even encrypted, never reaches this page. */
async function readRotation() {
  const [row] = await getDb()
    .select({ accessEpoch: guestAccessPolicy.accessEpoch, rotatedAt: guestAccessPolicy.rotatedAt })
    .from(guestAccessPolicy)
    .where(eq(guestAccessPolicy.id, 1));
  return row && { accessEpoch: row.accessEpoch, rotatedAt: toIsoUtcSeconds(row.rotatedAt) };
}

export default async function AccessPage() {
  const rotation = (await requireCoHostPage()) ? await readRotation() : undefined;
  return (
    <AdminShell title="Guest Access" ready={rotation !== undefined}>
      {rotation && <GuestAccessManager initial={rotation} />}
    </AdminShell>
  );
}
