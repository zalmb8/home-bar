import { AdminShell } from "@/components/access/admin-shell";
import { requireCoHostPage } from "@/components/access/cohost-page";
import { ModerationDashboard } from "@/components/reviews/ModerationDashboard";
import { listModerationReviews, parseModerationReviewsQuery } from "@/modules/reviews/moderation-service";

export const dynamic = "force-dynamic";

async function readFirstPage() {
  try {
    return await listModerationReviews(parseModerationReviewsQuery(new URLSearchParams("limit=50")));
  } catch {
    // Driver errors can carry SQL and connection details, so only the event is logged.
    console.error(JSON.stringify({ level: "error", event: "admin_moderation_read_failed" }));
    return undefined;
  }
}

export default async function ModerationPage() {
  // Authentication comes first: nothing is queried for anyone but a Co-Host.
  const initial = (await requireCoHostPage()) ? await readFirstPage() : undefined;
  return (
    <AdminShell title="Moderation" ready={initial !== undefined}>
      {initial && <ModerationDashboard initial={initial} />}
    </AdminShell>
  );
}
