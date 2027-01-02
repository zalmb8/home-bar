// Shared by every admin screen, so that they agree on what a refusal says about the drafts in this tab.
import { request, type Failure } from "@/components/catalog/admin/api";

/**
 * A 403 `FORBIDDEN_COHOST_REQUIRED` alone does not say the role was removed: once a session expires and its
 * cookie is cleared, a browser that also holds a Guest Pass is refused the same way. Only the session says
 * which it is, so pass that refusal through here before acting on it. The answer keeps the code only when
 * the role is confirmed removed; drafts are cleared in that case alone.
 */
export async function confirmRefusal(refusal: Failure): Promise<Failure> {
  const session = await request<{ user: { isCoHost: boolean } | null }>("/api/v1/auth/session");
  if (session.ok && session.data.user?.isCoHost === false) return refusal;
  if (session.ok && session.data.user === null) {
    return { ...refusal, status: 401, code: "UNAUTHORIZED", message: "Your Co-Host session expired. Sign in again." };
  }
  // Unknown, or still a Co-Host: a plain retryable failure, which keeps the drafts.
  return { ...refusal, status: 503, code: "SERVICE_UNAVAILABLE", message: "" };
}
