import type { Metadata } from "next";

import { AdminShell } from "@/components/access/admin-shell";
import { requireCoHostPage } from "@/components/access/cohost-page";
import { PromotionSettingsManager } from "@/components/promotion/PromotionSettingsManager";
import {
  MAX_COMMENT_ROTATION_SECONDS,
  MAX_SLIDE_DURATION_SECONDS,
  MIN_COMMENT_ROTATION_SECONDS,
  MIN_SLIDE_DURATION_SECONDS,
} from "@/db/schema/promotion";

export const dynamic = "force-dynamic";
export const metadata: Metadata = {
  title: "Promotion Mode Settings — Home Bar Admin",
  robots: { index: false, follow: false },
};

export default async function PromotionAdminPage() {
  // Authentication only: the client loads every record through the gated API.
  const ready = await requireCoHostPage();
  return (
    <AdminShell title="Promotion Mode" ready={ready}>
      {/* Passed as props, so that the database schema stays out of the browser bundle. */}
      <PromotionSettingsManager
        bounds={{
          slide: { min: MIN_SLIDE_DURATION_SECONDS, max: MAX_SLIDE_DURATION_SECONDS },
          comment: { min: MIN_COMMENT_ROTATION_SECONDS, max: MAX_COMMENT_ROTATION_SECONDS },
        }}
      />
    </AdminShell>
  );
}
