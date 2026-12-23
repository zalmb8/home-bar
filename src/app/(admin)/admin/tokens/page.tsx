import { AdminShell } from "@/components/access/admin-shell";
import { ApiTokensManager } from "@/components/access/ApiTokensManager";
import { requireCoHostPage } from "@/components/access/cohost-page";

export default async function TokensPage() {
  const ready = await requireCoHostPage();
  return (
    <AdminShell title="API Tokens" ready={ready}>
      {ready && <ApiTokensManager />}
    </AdminShell>
  );
}
