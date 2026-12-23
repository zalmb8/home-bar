// Test-only policies and handlers mirroring the media, deck, review, admin and auth routes of CTR-002.
import { authenticateRequest } from "@/modules/access/auth-middleware";
import type { PrincipalType, RoutePolicy } from "@/modules/access/types";

const base = { isPromotionRoute: false, failureMode: "api_json" } as const;
type BrowserPrincipal = Exclude<PrincipalType, "API_TOKEN">;
const READERS: BrowserPrincipal[] = ["GUEST_PASS", "BAR_GUEST_AUTH_UNLOCKED", "COHOST_BROWSER"];
const BROWSERS: BrowserPrincipal[] = ["ANONYMOUS", "BAR_GUEST_AUTH_LOCKED", ...READERS];
const ADMIN: PrincipalType[] = ["COHOST_BROWSER", "API_TOKEN"];

export const policies = {
  media: { ...base, allowedPrincipals: [...READERS, "DISPLAY_SESSION", "API_TOKEN"], requiredApiTokenScope: "read" },
  catalogRead: { ...base, allowedPrincipals: [...READERS, "API_TOKEN"], requiredApiTokenScope: "read" },
  catalogPage: { ...base, allowedPrincipals: READERS, failureMode: "html_gate_redirect" },
  deck: {
    allowedPrincipals: ["DISPLAY_SESSION"],
    hardBanReason: "promotion_display_only",
    isPromotionRoute: true,
    isCheckIn: true,
    rateLimitBucket: "promotion_checkin",
    failureMode: "api_json",
  },
  reviewsMe: {
    ...base,
    allowedPrincipals: ["BAR_GUEST_AUTH_UNLOCKED", "COHOST_BROWSER"],
    hardBanReason: "review_authorship_browser_only",
  },
  houseCodeView: { ...base, allowedPrincipals: ADMIN, requiredApiTokenScope: "admin", isCoHostOnly: true },
  adminWrite: { ...base, allowedPrincipals: ADMIN, requiredApiTokenScope: "write", isCoHostOnly: true },
  tokens: {
    ...base,
    allowedPrincipals: ["COHOST_BROWSER"],
    hardBanReason: "token_management_browser_only",
    isCoHostOnly: true,
  },
  houseCodeUnlock: { ...base, allowedPrincipals: BROWSERS, hardBanReason: "browser_auth_only" },
  upload: {
    ...base,
    allowedPrincipals: ADMIN,
    requiredApiTokenScope: "write",
    isCoHostOnly: true,
    rateLimitBucket: "photo_upload",
  },
  pairingClaim: {
    ...base,
    allowedPrincipals: BROWSERS,
    hardBanReason: "browser_pairing_only",
    rateLimitBucket: "pairing_claim",
  },
  closed: { ...base, allowedPrincipals: [] },
} satisfies Record<string, RoutePolicy>;

export async function handle(policy: RoutePolicy, request: Request) {
  const result = await authenticateRequest(request, policy);
  if (!result.ok) return { result, response: result.response, auth: null };
  const headers = new Headers(result.auth.rateLimitHeaders);
  for (const cookie of result.auth.setCookieHeaders) headers.append("set-cookie", cookie);
  return { result, response: new Response(null, { status: 200, headers }), auth: result.auth };
}
