export const COOKIE_IDENTITY = "hb_identity";
export const COOKIE_GUEST_PASS = "hb_guest_pass";
export const COOKIE_DISPLAY = "hb_display";
export const COOKIE_OIDC_TX = "hb_oidc_tx";
export const COOKIE_PAIR_POLL = "hb_pair_poll";

export const COOKIE_IDENTITY_TTL_SECONDS = 1_209_600; // 14 days
export const COOKIE_GUEST_PASS_TTL_SECONDS = 86_400; // 24 hours
export const COOKIE_DISPLAY_TTL_SECONDS = 31_536_000; // 365 days
export const COOKIE_OIDC_TX_TTL_SECONDS = 600;
export const COOKIE_PAIR_POLL_TTL_SECONDS = 600;

interface CookieEnv {
  APP_ENV: string;
  APP_ORIGIN: string;
}

/** `Secure` is dropped only for plain-HTTP loopback outside production. */
export function shouldUseSecureCookies(env: CookieEnv): boolean {
  if (env.APP_ENV === "production") return true;
  try {
    const { protocol, hostname } = new URL(env.APP_ORIGIN);
    // Exact hostname match: a prefix test would accept http://localhost.evil.com.
    return !(protocol === "http:" && (hostname === "localhost" || hostname === "127.0.0.1"));
  } catch {
    return true;
  }
}

const COOKIE_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
// Printable ASCII without space or ";". Spaces would be trimmed away when parsed back.
const COOKIE_VALUE = /^[\x21-\x3a\x3c-\x7e]*$/;

function buildCookie(name: string, value: string, attributes: string, env: CookieEnv): string {
  const secure = shouldUseSecureCookies(env) ? "; Secure" : "";
  return `${name}=${value}; Path=/; HttpOnly; SameSite=Lax; ${attributes}${secure}`;
}

function assertCookieName(name: string): void {
  if (!COOKIE_NAME.test(name)) throw new TypeError("Invalid cookie name");
}

export function serializeSetCookie(
  name: string,
  value: string,
  maxAgeSeconds: number,
  env: CookieEnv,
): string {
  assertCookieName(name);
  // The value is a credential, so it never appears in the error.
  if (!COOKIE_VALUE.test(value)) throw new TypeError("Invalid cookie value");
  if (!Number.isFinite(maxAgeSeconds)) throw new TypeError("Invalid cookie Max-Age");
  return buildCookie(name, value, `Max-Age=${Math.floor(maxAgeSeconds)}`, env);
}

export function serializeClearCookie(name: string, env: CookieEnv): string {
  assertCookieName(name);
  return buildCookie(name, "", "Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT", env);
}

export function appendSetCookie(headers: Headers, setCookieValue: string): void {
  headers.append("Set-Cookie", setCookieValue);
}

/** The first occurrence of a name wins. Values are returned as sent, without decoding. */
export function parseCookies(cookieHeader: string | null): Map<string, string> {
  const cookies = new Map<string, string>();
  for (const segment of cookieHeader?.split(";") ?? []) {
    const separator = segment.indexOf("=");
    if (separator < 0) continue;
    const name = segment.slice(0, separator).trim();
    if (name && !cookies.has(name)) cookies.set(name, segment.slice(separator + 1).trim());
  }
  return cookies;
}
