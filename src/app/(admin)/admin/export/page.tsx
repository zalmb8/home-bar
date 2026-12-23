import { AdminShell } from "@/components/access/admin-shell";
import { requireCoHostPage } from "@/components/access/cohost-page";
import { ExportBackupClient } from "@/components/media/ExportBackupClient";

export default async function ExportPage() {
  // authenticatePage with the Co-Host-only page policy; renders nothing if it cannot be decided.
  const ready = await requireCoHostPage();
  return (
    <AdminShell title="Backup Export" ready={ready}>
      {ready && <ExportBackupClient />}
    </AdminShell>
  );
}
