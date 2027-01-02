// Shared by the settings form and the Deck Preview, so that both treat a refusal alike.
import { confirmRefusal } from "@/components/access/admin-refusal";
import type { Failure, Result } from "@/components/catalog/admin/api";

/** A 401, or a 403 because another credential in this browser (a paired display) was judged instead. */
export const signedOut = ({ status, code }: Failure) => status === 401 || code === "FORBIDDEN_SCOPE";

/** The role is gone only if the answer still says so after the session check. */
export const removedCoHost = ({ code }: Failure) => code === "FORBIDDEN_COHOST_REQUIRED";

/** A result with a "not a Co-Host" refusal checked against the session before anyone acts on it. */
export async function confirmed<T>(result: Result<T>): Promise<Result<T>> {
  return !result.ok && removedCoHost(result) ? confirmRefusal(result) : result;
}
