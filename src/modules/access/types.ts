import type { ApiErrorCode } from "@/lib/http/errors";

export type PrincipalType =
  | "ANONYMOUS" | "GUEST_PASS" | "BAR_GUEST_AUTH_UNLOCKED" | "BAR_GUEST_AUTH_LOCKED"
  | "COHOST_BROWSER" | "DISPLAY_SESSION" | "API_TOKEN";
export type ApiTokenScope = "read" | "write" | "admin";

export interface AuthContext {
  principalType: PrincipalType;
  userProfileId: string | null;
  userSessionId: string | null;
  displayName: string | null;          // API_TOKEN: the token's label
  isCoHost: boolean;
  hasGuestAccess: boolean;
  guestPassEpoch: number | null;
  guestPassExpiresAt: string | null;   // YYYY-MM-DDTHH:MM:SSZ
  displaySessionId: string | null;
  apiTokenId: string | null;
  apiTokenScope: ApiTokenScope | null;
  requestId: string;
  setCookieHeaders: string[];          // handlers append every entry to the response
  rateLimitHeaders: Record<string, string>;
}

interface RoutePolicyBase {
  hardBanReason?: string;
  isPromotionRoute: boolean;
  isCoHostOnly?: boolean;
  rateLimitBucket?: "api_read" | "api_mutation" | "review_mutation" | "photo_upload" | "promotion_checkin" | "pairing_claim" | "gate_preview_media";
  isCheckIn?: boolean;
  failureMode: "api_json" | "html_gate_redirect" | "promotion_pairing_screen";
}

/** A policy that can admit an API Token must say which scope the token needs. */
export type RoutePolicy = RoutePolicyBase &
  (
    | { allowedPrincipals: readonly Exclude<PrincipalType, "API_TOKEN">[]; requiredApiTokenScope?: never }
    | { allowedPrincipals: readonly PrincipalType[]; requiredApiTokenScope: ApiTokenScope }
  );

export type AuthResult =
  | { ok: true; auth: AuthContext }
  | { ok: false; code: ApiErrorCode; response: Response; setCookieHeaders: string[] };
