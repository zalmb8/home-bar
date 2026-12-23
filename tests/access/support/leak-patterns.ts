// What counts as a leak (NFR-001, NFR-004). Imported by the Vitest audit and the Playwright suite, so it
// depends on neither test runner.
const PATTERNS: [string, RegExp][] = [
  ["email address", /[A-Za-z0-9._+-]+(?:@|%40)[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/],
  ["raw API Token", /hb_tok_[0-9A-Za-z]{8}_[A-Za-z0-9_-]{43}/],
  // ID tokens are JWTs; none of the app's own tokens are.
  ["JWT", /eyJ[\w-]{5,}\.eyJ[\w-]{2,}\./],
  ["Google access token", /ya29\.[\w-]+/],
  ["Google refresh token", /1\/\/[\w-]{10,}/],
];

export interface LeakRules {
  /** Exact values that must never appear, keyed by value, with the label to report. */
  secrets?: ReadonlyMap<string, string>;
  /** Plaintext House Codes, upper case. */
  houseCodes?: Iterable<string>;
  /** What a deliberate response may carry. */
  allow?: { houseCode?: boolean; apiToken?: boolean };
}

/** The labels of everything in `text` that must not be there. */
export function leaksIn(text: string, { secrets, houseCodes = [], allow = {} }: LeakRules = {}): string[] {
  const found = PATTERNS.filter(([label]) => !(allow.apiToken && label === "raw API Token"))
    .filter(([, pattern]) => pattern.test(text))
    .map(([label]) => label);
  for (const [value, label] of secrets ?? []) if (text.includes(value)) found.push(label);
  if (!allow.houseCode) {
    const upper = text.toUpperCase();
    for (const code of houseCodes) if (upper.includes(code)) found.push("plaintext House Code");
  }
  return found;
}

/** The only response that may carry a raw API Token. */
export const createsApiToken = (method: string, path: string, status: number) =>
  method === "POST" && path === "/api/v1/tokens" && status === 201;

/** The only responses that may carry a plaintext House Code: reveal and rotate. */
export const revealsHouseCode = (method: string, path: string, status: number) =>
  (method === "GET" || method === "POST") && path === "/api/v1/access/house-code" && status === 200;
