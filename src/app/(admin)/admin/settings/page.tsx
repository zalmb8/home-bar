import { AdminShell } from "@/components/access/admin-shell";
import { requireCoHostPage } from "@/components/access/cohost-page";
import { SettingsHub } from "@/components/access/SettingsHub";

export default async function SettingsPage() {
  const ready = await requireCoHostPage();
  return (
    <AdminShell title="Settings" ready={ready}>
      {ready && <SettingsHub />}
    </AdminShell>
  );
}
