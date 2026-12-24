// Shared by the settings form and the Deck Preview, so that both prompt for sign-in alike.
import type { Failure } from "@/components/catalog/admin/api";

/** A 401, or a 403 because another credential in this browser (a paired display) was judged instead. */
export const signedOut = ({ status, code }: Failure) =>
  status === 401 || code === "FORBIDDEN_COHOST_REQUIRED" || code === "FORBIDDEN_SCOPE";
