// Server-only guard and searchParam helpers shared by the catalog pages.
import { redirect } from "next/navigation";

import { authenticatePage } from "@/modules/access/page-auth";
import { logDbWarning } from "@/modules/access/rate-limit";
import type { AuthContext, RoutePolicy } from "@/modules/access/types";

const CATALOG_PAGE_POLICY = {
  allowedPrincipals: ["GUEST_PASS", "BAR_GUEST_AUTH_UNLOCKED", "COHOST_BROWSER"],
  isPromotionRoute: false,
  isCheckIn: false,
  failureMode: "html_gate_redirect",
} satisfies RoutePolicy;

export type SearchParams = Promise<Record<string, string | string[] | undefined>>;

/**
 * Must run before any catalog read: the read service does not authenticate. A caller that is
 * refused goes to `/gate`; an undecidable one throws to the route's error boundary.
 */
export async function requireCatalogPage(): Promise<AuthContext> {
  const result = await authenticatePage(CATALOG_PAGE_POLICY);
  if (result.ok) return result.auth;
  if (result.response.status === 503) throw new Error("Catalog authentication unavailable");
  redirect("/gate");
}

/**
 * Runs catalog reads. A database error carries its SQL and bound values, which include what the
 * guest searched for, so only its code is logged and a bare error reaches the boundary (NFR-001).
 * Never call `redirect()` inside `read`.
 */
export async function readCatalog<T>(requestId: string, read: () => Promise<T>): Promise<T> {
  try {
    return await read();
  } catch (error) {
    logDbWarning("catalog_page_read_failed", error, requestId);
    throw new Error("Catalog read failed");
  }
}

export function toURLSearchParams(params: Awaited<SearchParams>): URLSearchParams {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    for (const item of Array.isArray(value) ? value : [value]) {
      if (item !== undefined) search.append(key, item);
    }
  }
  return search;
}

export const hrefWith = (path: string, search: URLSearchParams) =>
  search.toString() ? `${path}?${search}` : path;
