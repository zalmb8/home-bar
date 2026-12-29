// Typed `/api/v1` client for the local catalog importer: config, secret redaction, Idempotency-Keys,
// client-side pacing and bounded retries. No error thrown here carries the API Token or the origin.
import { createHash } from "node:crypto";

import type { INGREDIENT_CATEGORIES } from "../../src/db/schema/catalog";

// ---------------------------------------------------------------------------
// Config and redaction
// ---------------------------------------------------------------------------

export interface ImportClientConfig {
  origin: string;
  token: string;
}

export interface ImportSecrets {
  token?: string;
  origin?: string;
}

export class ImportConfigError extends Error {
  override name = "ImportConfigError";
}

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
const TOKEN_FORMAT = /^hb_tok_[\x21-\x7e]+$/;
const REDACTED = "[REDACTED]";
// The value may have come from either variable.
const ORIGIN_VARS = "HOME_BAR_ORIGIN (or APP_ORIGIN)";

function normalizeOrigin(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    // The URL parser's own error quotes its input, so it is not rethrown.
    throw new ImportConfigError(`${ORIGIN_VARS} is not a valid URL.`);
  }
  if (url.username || url.password) throw new ImportConfigError(`${ORIGIN_VARS} must not contain credentials.`);
  if (/[?#]/.test(raw)) throw new ImportConfigError(`${ORIGIN_VARS} must not contain a query or fragment.`);
  if (url.pathname !== "" && url.pathname !== "/") throw new ImportConfigError(`${ORIGIN_VARS} must not have a path.`);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname))) {
    throw new ImportConfigError(`${ORIGIN_VARS} must use https (http is allowed for loopback hosts only).`);
  }
  return url.origin;
}

function assertToken(token: string): void {
  if (!TOKEN_FORMAT.test(token)) {
    throw new ImportConfigError("HOME_BAR_API_TOKEN must be an hb_tok_ API Token without whitespace.");
  }
}

export function loadImportClientConfig(env: Record<string, string | undefined> = process.env): ImportClientConfig {
  const origin = env.HOME_BAR_ORIGIN?.trim() || env.APP_ORIGIN?.trim();
  if (!origin) throw new ImportConfigError("Set HOME_BAR_ORIGIN (or APP_ORIGIN) to the Home Bar origin.");
  const token = env.HOME_BAR_API_TOKEN;
  if (!token) throw new ImportConfigError("Set HOME_BAR_API_TOKEN to a write-scoped API Token.");
  assertToken(token);
  return { origin: normalizeOrigin(origin), token };
}

const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export function redactImportSecrets(text: string, { token, origin }: ImportSecrets = {}): string {
  let result = token ? text.replaceAll(token, REDACTED) : text;
  result = result.replace(/hb_tok_[A-Za-z0-9_-]+/g, REDACTED);
  if (!origin) return result;

  const needles = [origin.replace(/\/+$/, "")];
  try {
    const url = new URL(origin);
    // Network errors name the bare host, and an IPv6 address without its brackets.
    needles.push(url.origin, url.host, url.hostname, url.hostname.replace(/^\[|\]$/g, ""));
  } catch {
    // Not a URL: only the literal value can be matched.
  }
  for (const needle of needles) {
    if (needle) result = result.replace(new RegExp(escapeRegExp(needle), "gi"), REDACTED);
  }
  return result;
}

// ---------------------------------------------------------------------------
// Idempotency-Key
// ---------------------------------------------------------------------------

export interface IdempotencyFingerprint {
  method: string;
  path: string;
  payload: string | Uint8Array;
}

/** `imp-v1-<scope>-<sha256>`: the same request always gets the same key, a changed one a new key. */
export function buildIdempotencyKey(scope: string, { method, path, payload }: IdempotencyFingerprint): string {
  if (!/^[a-z0-9-]{1,40}$/.test(scope)) throw new Error("Idempotency scope must be 1-40 of a-z, 0-9 or '-'.");
  const hash = createHash("sha256")
    // A JSON header ends unambiguously, so no field can run into the payload.
    .update(JSON.stringify([scope, method.toUpperCase(), path]))
    .update(payload)
    .digest("base64url");
  return `imp-v1-${scope}-${hash}`;
}

/** Sorted keys, so a manifest's key order changes neither the wire bytes nor the Idempotency-Key. */
const canonicalJson = (value: unknown): string =>
  JSON.stringify(value, (_key, entry: unknown) =>
    entry && typeof entry === "object" && !Array.isArray(entry)
      ? Object.fromEntries(Object.entries(entry).sort(([a], [b]) => (a < b ? -1 : 1)))
      : entry,
  );

// ---------------------------------------------------------------------------
// Pacer
// ---------------------------------------------------------------------------

export type RateLimitKind = "read" | "write" | "photo";

/** Mirrors `api_read`, `api_mutation` and `photo_upload` in src/modules/access/rate-limit.ts. */
export const PACER_QUOTAS: Record<RateLimitKind, { limit: number; windowMs: number; burst: number }> = {
  read: { limit: 120, windowMs: 60_000, burst: 30 },
  write: { limit: 30, windowMs: 60_000, burst: 10 },
  photo: { limit: 10, windowMs: 60_000, burst: 10 },
};

export interface Clock {
  now: () => number;
  sleep: (ms: number) => Promise<void>;
}

const realClock: Clock = {
  now: () => Date.now(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

export class TokenBucketPacer {
  private readonly clock: Clock;
  private readonly states = new Map<RateLimitKind, { tokens: number; updatedMs: number }>();
  private readonly queues = new Map<RateLimitKind, Promise<void>>();

  constructor(clock: Partial<Clock> = {}) {
    this.clock = { ...realClock, ...clock };
  }

  /** Resolves once a request of this kind may be sent. Callers of one kind are served in order. */
  acquire(kind: RateLimitKind): Promise<void> {
    const turn = (this.queues.get(kind) ?? Promise.resolve()).then(() => this.take(kind));
    this.queues.set(kind, turn.catch(() => undefined));
    return turn;
  }

  /**
   * Lowers the local count when the server reports noticeably less, say after an earlier run. The one
   * token of slack keeps the server's rounding down from slowing a steady run.
   */
  observeRemaining(kind: RateLimitKind, remaining: number): void {
    const state = this.refill(kind);
    if (state.tokens > remaining + 1) state.tokens = remaining;
  }

  private refill(kind: RateLimitKind) {
    const { limit, windowMs, burst } = PACER_QUOTAS[kind];
    const now = this.clock.now();
    const state = this.states.get(kind) ?? { tokens: burst, updatedMs: now };
    state.tokens = Math.min(burst, state.tokens + (Math.max(0, now - state.updatedMs) * limit) / windowMs);
    state.updatedMs = now;
    this.states.set(kind, state);
    return state;
  }

  private async take(kind: RateLimitKind): Promise<void> {
    const { limit, windowMs } = PACER_QUOTAS[kind];
    for (;;) {
      const state = this.refill(kind);
      // The tolerance absorbs floating-point error in the refill.
      if (state.tokens >= 1 - 1e-9) {
        state.tokens -= 1;
        return;
      }
      await this.clock.sleep(Math.ceil(((1 - state.tokens) * windowMs) / limit));
    }
  }
}

// ---------------------------------------------------------------------------
// Errors and Retry-After
// ---------------------------------------------------------------------------

export interface ImportApiErrorInit {
  /** 0 when no HTTP response arrived. */
  status: number;
  code: string;
  message: string;
  retryable?: boolean;
  requestId?: string | null;
  details?: Record<string, unknown> | null;
}

/** `message`, `code`, `requestId` and `details` must already be redacted. */
export class ImportApiError extends Error {
  override name = "ImportApiError";
  readonly status: number;
  readonly code: string;
  readonly retryable: boolean;
  readonly requestId: string | null;
  readonly details: Record<string, unknown> | null;

  constructor(init: ImportApiErrorInit) {
    super(init.message);
    this.status = init.status;
    this.code = init.code;
    this.retryable = init.retryable ?? false;
    this.requestId = init.requestId ?? null;
    this.details = init.details ?? null;
  }
}

/** 401 or 403: the run cannot succeed, so the caller should stop. */
export class ImportAuthError extends ImportApiError {
  override name = "ImportAuthError";
}

const MIN_WAIT_MS = 1_000;
const MAX_WAIT_MS = 120_000;
const RETRYABLE_STATUSES = new Set([429, 503, 504]);

/** Delay-seconds or an HTTP-date, clamped to [1s, 120s]; null when absent or unreadable. */
export function parseRetryAfterMs(header: string | null, now: number): number | null {
  const value = header?.trim();
  if (!value) return null;
  let ms: number;
  if (/^\d+(\.\d+)?$/.test(value)) ms = Number(value) * 1000;
  // Date.parse also accepts strings such as "-5", so require a month or weekday name.
  else if (/[a-z]{3}/i.test(value)) ms = Date.parse(value) - now;
  else return null;
  return Number.isNaN(ms) ? null : Math.min(MAX_WAIT_MS, Math.max(MIN_WAIT_MS, Math.ceil(ms)));
}

// ---------------------------------------------------------------------------
// Request and response DTOs
// ---------------------------------------------------------------------------

export type ApiIngredientCategory = (typeof INGREDIENT_CATEGORIES)[number];
export type ApiStockMode = "direct" | "bottle_derived";

export interface ApiPagination {
  limit: number;
  offset: number;
  total: number;
  hasMore: boolean;
}

export interface ApiPage<T> {
  items: T[];
  pagination: ApiPagination;
}

export interface ApiBottle {
  id: string;
  brandName: string;
  inStock: boolean;
  note: string | null;
  pinnedCocktailCount: number;
  createdAt: string;
  updatedAt: string;
}

export interface ApiBottleListItem extends ApiBottle {
  ingredientId: string;
  ingredientName: string;
  ingredientCategory: ApiIngredientCategory;
}

export interface ApiIngredient {
  id: string;
  name: string;
  category: ApiIngredientCategory;
  stockMode: ApiStockMode;
  directInStock: boolean;
  inStock: boolean;
  bottleCount: number;
  inStockBottleCount: number;
  referencingCocktailCount: number;
  createdAt: string;
  updatedAt: string;
  bottles: ApiBottle[];
}

export interface ApiIngredientMutationResponse extends ApiIngredient {
  affectedMakeableCocktailCount: number;
}

export interface ApiBottleMutationResponse {
  bottle: ApiBottle & { ingredientId: string };
  ingredient: Pick<ApiIngredient, "id" | "name" | "stockMode" | "inStock" | "bottleCount" | "inStockBottleCount">;
  affectedMakeableCocktailCount: number;
}

export interface ApiPhotoVariant {
  url: string;
  width: number;
  height: number;
  byteSize: number;
  mimeType: "image/webp";
}

export type ApiPhotoVariants = Record<"thumb" | "detail" | "display", ApiPhotoVariant>;

export interface ApiCocktailPhoto {
  id: string;
  isHero: boolean;
  displayOrder: number;
  altText: string | null;
  variants: ApiPhotoVariants;
  createdAt: string;
}

export interface ApiMissingItem {
  recipeItemId: string;
  ingredientId: string;
  ingredientName: string;
  pinnedBottleId: string | null;
  pinnedBottleName: string | null;
  reason: "ingredient_out_of_stock" | "pinned_bottle_out_of_stock";
}

interface ApiCocktailBase {
  id: string;
  name: string;
  description: string | null;
  baseSpirit: string | null;
  flavorProfiles: string[];
  tags: string[];
  isMakeable: boolean;
  missingRequiredItems: ApiMissingItem[];
  aggregateRating: { averageRating: number | null; reviewCount: number };
  createdAt: string;
  updatedAt: string;
}

export type ApiRecipeBottle = Pick<ApiBottle, "id" | "brandName" | "inStock" | "note">;

export interface ApiCocktailCard extends ApiCocktailBase {
  photoCount: number;
  heroPhoto: { id: string; altText: string | null; variants: ApiPhotoVariants } | null;
  matchedBottles: (ApiRecipeBottle & { ingredientId: string; isPinned: boolean })[];
}

export interface ApiRecipeItem {
  id: string;
  displayOrder: number;
  quantity: number | null;
  unit: string;
  preparationNote: string | null;
  isRequired: boolean;
  isSatisfied: boolean;
  ingredient: { id: string; name: string; category: ApiIngredientCategory; stockMode: ApiStockMode; inStock: boolean };
  pinnedBottle: ApiRecipeBottle | null;
  availableBottles: ApiRecipeBottle[];
}

export interface ApiCocktailDetail extends ApiCocktailBase {
  preparationSteps: string[];
  preparationNotes: string | null;
  attribution: string | null;
  recipeItems: ApiRecipeItem[];
  photos: ApiCocktailPhoto[];
  totalReviewCount?: number;
}

export interface ApiPhotoOrderResponse {
  cocktailId: string;
  photos: ApiCocktailPhoto[];
}

export interface IngredientCreateBody {
  name: string;
  category: ApiIngredientCategory;
  inStock?: boolean;
}
export type IngredientPatchBody = Partial<IngredientCreateBody>;

export interface BottleCreateBody {
  brandName: string;
  inStock?: boolean;
  note?: string | null;
}
export type BottlePatchBody = Partial<BottleCreateBody>;

export interface RecipeItemBody {
  ingredientId: string;
  pinnedBottleId?: string | null;
  quantity?: number | null;
  unit: string;
  preparationNote?: string | null;
  isRequired?: boolean;
  displayOrder: number;
}

export interface CocktailBody {
  name: string;
  description?: string | null;
  preparationSteps: string[];
  preparationNotes?: string | null;
  attribution?: string | null;
  baseSpirit?: string | null;
  flavorProfiles?: string[];
  tags?: string[];
  recipeItems: RecipeItemBody[];
}

export interface PhotoUpload {
  fileBytes: Uint8Array;
  filename: string;
  mimeType: string;
  isHero?: boolean;
  displayOrder?: number;
  altText?: string | null;
}

export interface PhotoPatchBody {
  isHero?: boolean;
  altText?: string | null;
}

// ---------------------------------------------------------------------------
// Client
// ---------------------------------------------------------------------------

export interface ImportApiClientOptions extends Partial<Clock> {
  fetch?: typeof fetch;
  pacer?: TokenBucketPacer;
  maxRetries?: number;
  timeoutMs?: number;
  photoTimeoutMs?: number;
  maxPages?: number;
}

interface RequestSpec {
  method: "GET" | "POST" | "PUT" | "PATCH";
  path: string;
  kind: RateLimitKind;
  body?: string | FormData;
  idempotencyKey?: string;
}

const PAGE_SIZE = 100;

/** Ids go into the URL path, where "." and ".." would reach another route. */
function segment(id: string): string {
  if (!/^[A-Za-z0-9-]+$/.test(id)) throw new Error("Invalid resource id.");
  return id;
}

export class ImportApiClient {
  // Private fields stay out of console.log and JSON.stringify.
  readonly #origin: string;
  readonly #token: string;
  private readonly fetchImpl: typeof fetch;
  private readonly clock: Clock;
  private readonly pacer: TokenBucketPacer;
  private readonly maxRetries: number;
  private readonly timeoutMs: number;
  private readonly photoTimeoutMs: number;
  private readonly maxPages: number;

  constructor(config: ImportClientConfig, options: ImportApiClientOptions = {}) {
    assertToken(config.token);
    this.#origin = normalizeOrigin(config.origin);
    this.#token = config.token;
    this.fetchImpl = options.fetch ?? fetch;
    this.clock = { now: options.now ?? realClock.now, sleep: options.sleep ?? realClock.sleep };
    this.pacer = options.pacer ?? new TokenBucketPacer(this.clock);
    this.maxRetries = options.maxRetries ?? 5;
    this.timeoutMs = options.timeoutMs ?? 30_000;
    this.photoTimeoutMs = options.photoTimeoutMs ?? 120_000;
    this.maxPages = options.maxPages ?? 200;
  }

  // Reads

  listAllIngredients(): Promise<(ApiIngredient & { bottles: ApiBottle[] })[]> {
    return this.listAll("/api/v1/ingredients?includeBottles=true&");
  }

  listAllBottles(): Promise<ApiBottleListItem[]> {
    return this.listAll("/api/v1/bottles?");
  }

  listAllCocktails(): Promise<ApiCocktailCard[]> {
    return this.listAll("/api/v1/cocktails?makeableOnly=false&");
  }

  async getCocktailDetail(cocktailId: string): Promise<ApiCocktailDetail> {
    return this.request({ method: "GET", path: `/api/v1/cocktails/${segment(cocktailId)}`, kind: "read" });
  }

  // Writes

  async createIngredient(body: IngredientCreateBody, idempotencyKey?: string): Promise<ApiIngredient> {
    return this.postJson("ingredient", "/api/v1/ingredients", body, idempotencyKey);
  }

  async patchIngredient(ingredientId: string, body: IngredientPatchBody): Promise<ApiIngredientMutationResponse> {
    return this.writeJson("PATCH", `/api/v1/ingredients/${segment(ingredientId)}`, body);
  }

  async setIngredientStock(ingredientId: string, inStock: boolean): Promise<ApiIngredientMutationResponse> {
    return this.writeJson("PUT", `/api/v1/ingredients/${segment(ingredientId)}/stock`, { inStock });
  }

  async createBottle(
    ingredientId: string,
    body: BottleCreateBody,
    idempotencyKey?: string,
  ): Promise<ApiBottleMutationResponse> {
    return this.postJson("bottle", `/api/v1/ingredients/${segment(ingredientId)}/bottles`, body, idempotencyKey);
  }

  async patchBottle(bottleId: string, body: BottlePatchBody): Promise<ApiBottleMutationResponse> {
    return this.writeJson("PATCH", `/api/v1/bottles/${segment(bottleId)}`, body);
  }

  async setBottleStock(bottleId: string, inStock: boolean): Promise<ApiBottleMutationResponse> {
    return this.writeJson("PUT", `/api/v1/bottles/${segment(bottleId)}/stock`, { inStock });
  }

  async createCocktail(body: CocktailBody, idempotencyKey?: string): Promise<ApiCocktailDetail> {
    return this.postJson("cocktail", "/api/v1/cocktails", body, idempotencyKey);
  }

  async replaceCocktail(cocktailId: string, body: CocktailBody): Promise<ApiCocktailDetail> {
    return this.writeJson("PUT", `/api/v1/cocktails/${segment(cocktailId)}`, body);
  }

  // Photos

  async uploadCocktailPhoto(
    cocktailId: string,
    { fileBytes, filename, mimeType, isHero, displayOrder, altText }: PhotoUpload,
    idempotencyKey?: string,
  ): Promise<ApiCocktailPhoto> {
    const path = `/api/v1/cocktails/${segment(cocktailId)}/photos`;
    const form = new FormData();
    form.set("file", new Blob([new Uint8Array(fileBytes)], { type: mimeType }), filename);
    if (isHero !== undefined) form.set("isHero", String(isHero));
    if (displayOrder !== undefined) form.set("displayOrder", String(displayOrder));
    if (altText != null) form.set("altText", altText);
    // The multipart boundary differs on every send, so the key hashes what the server compares.
    // Defaults and trimming match the server, so requests it treats as identical share a key.
    const payload = canonicalJson({
      isHero: isHero ?? false,
      displayOrder: displayOrder ?? null,
      altText: altText?.trim() || null,
      sha256: createHash("sha256").update(fileBytes).digest("hex"),
    });
    return this.request({
      method: "POST",
      path,
      kind: "photo",
      body: form,
      idempotencyKey: idempotencyKey ?? buildIdempotencyKey("photo", { method: "POST", path, payload }),
    });
  }

  async patchCocktailPhoto(cocktailId: string, photoId: string, body: PhotoPatchBody): Promise<ApiCocktailPhoto> {
    return this.writeJson("PATCH", `/api/v1/cocktails/${segment(cocktailId)}/photos/${segment(photoId)}`, body);
  }

  async reorderCocktailPhotos(cocktailId: string, photoIds: string[]): Promise<ApiPhotoOrderResponse> {
    return this.writeJson("PUT", `/api/v1/cocktails/${segment(cocktailId)}/photos/order`, { photoIds });
  }

  // Transport

  private postJson<T>(scope: string, path: string, body: object, idempotencyKey?: string): Promise<T> {
    const json = canonicalJson(body);
    return this.request({
      method: "POST",
      path,
      kind: "write",
      body: json,
      idempotencyKey: idempotencyKey ?? buildIdempotencyKey(scope, { method: "POST", path, payload: json }),
    });
  }

  private writeJson<T>(method: "PUT" | "PATCH", path: string, body: object): Promise<T> {
    return this.request({ method, path, kind: "write", body: canonicalJson(body) });
  }

  /** `base` ends in "?" or "&". */
  private async listAll<T>(base: string): Promise<T[]> {
    const items: T[] = [];
    for (let page = 0; page < this.maxPages; page += 1) {
      const path = `${base}limit=${PAGE_SIZE}&offset=${items.length}`;
      const body = await this.request<Partial<ApiPage<T>>>({ method: "GET", path, kind: "read" });
      if (!Array.isArray(body?.items) || typeof body.pagination?.hasMore !== "boolean") {
        throw this.failure(200, "INVALID_RESPONSE", `GET ${path} did not return a page.`);
      }
      items.push(...body.items);
      if (!body.pagination.hasMore || body.items.length === 0) return items;
    }
    throw this.failure(200, "PAGINATION_LIMIT", `GET ${base} still had more after ${this.maxPages} pages.`);
  }

  private redact(text: string): string {
    return redactImportSecrets(text, { token: this.#token, origin: this.#origin });
  }

  /** Walks the value, because redacting serialized JSON can break its escapes. */
  private redactDeep(value: unknown): unknown {
    if (typeof value === "string") return this.redact(value);
    if (Array.isArray(value)) return value.map((entry) => this.redactDeep(entry));
    if (!value || typeof value !== "object") return value;
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [this.redact(key), this.redactDeep(entry)]),
    );
  }

  private failure(status: number, code: string, message: string, retryable = false): ImportApiError {
    return new ImportApiError({ status, code, message: this.redact(message), retryable });
  }

  /**
   * Every request is safe to repeat: GET reads, PUT and PATCH set values, and POST carries an
   * Idempotency-Key. So transient failures of any method are retried.
   */
  private async request<T>(spec: RequestSpec): Promise<T> {
    const label = `${spec.method} ${spec.path}`;
    for (let attempt = 0; ; attempt += 1) {
      await this.pacer.acquire(spec.kind);
      const backoffMs = Math.min(MAX_WAIT_MS, MIN_WAIT_MS * 2 ** attempt);
      let response: Response;
      let text: string;
      try {
        ({ response, text } = await this.send(spec));
      } catch (error) {
        if (attempt < this.maxRetries) {
          await this.clock.sleep(backoffMs);
          continue;
        }
        // The original error is not attached: it and its cause can name the host.
        let reason = error instanceof Error ? error.message : String(error);
        // fetch reports only "fetch failed"; the cause's code says why.
        const code = (error as { cause?: { code?: unknown } } | null)?.cause?.code;
        if (typeof code === "string") reason += ` (${code})`;
        throw this.failure(0, "NETWORK_ERROR", `${label} failed: ${reason}`, true);
      }

      const remaining = response.headers.get("X-RateLimit-Remaining");
      if (remaining !== null && /^\d+$/.test(remaining)) this.pacer.observeRemaining(spec.kind, Number(remaining));

      if (response.ok) {
        try {
          return JSON.parse(text) as T;
        } catch {
          throw this.failure(response.status, "INVALID_RESPONSE", `${label} returned a body that is not JSON.`);
        }
      }
      if (RETRYABLE_STATUSES.has(response.status) && attempt < this.maxRetries) {
        const retryAfter = parseRetryAfterMs(response.headers.get("Retry-After"), this.clock.now());
        await this.clock.sleep(retryAfter ?? backoffMs);
        continue;
      }
      throw this.responseError(label, response.status, text);
    }
  }

  private async send(spec: RequestSpec): Promise<{ response: Response; text: string }> {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.#token}`,
      Accept: "application/json",
    };
    // FormData sets its own Content-Type, with the boundary.
    if (typeof spec.body === "string") headers["Content-Type"] = "application/json";
    if (spec.idempotencyKey !== undefined) headers["Idempotency-Key"] = spec.idempotencyKey;

    const timeoutMs = spec.kind === "photo" ? this.photoTimeoutMs : this.timeoutMs;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error(`timed out after ${timeoutMs}ms`)), timeoutMs);
    try {
      const response = await this.fetchImpl(`${this.#origin}${spec.path}`, {
        method: spec.method,
        headers,
        body: spec.body,
        // Never follow: a redirect could carry the Authorization header to another host.
        redirect: "manual",
        signal: controller.signal,
      });
      // Read under the same timer, so a stalled body cannot hang the run.
      return { response, text: await response.text() };
    } finally {
      clearTimeout(timer);
    }
  }

  private responseError(label: string, status: number, text: string): ImportApiError {
    if (status >= 300 && status < 400) {
      return this.failure(status, "REDIRECT_REFUSED", `${label} was redirected. Check HOME_BAR_ORIGIN.`);
    }
    let envelope: Record<string, unknown> = {};
    try {
      const parsed = JSON.parse(text) as { error?: unknown } | null;
      if (parsed?.error && typeof parsed.error === "object") envelope = parsed.error as Record<string, unknown>;
    } catch {
      // A proxy's HTML or plain-text error page: only the status is reported.
    }
    const code = typeof envelope.code === "string" ? this.redact(envelope.code) : `HTTP_${status}`;
    const message = typeof envelope.message === "string" ? envelope.message : "No error message in the response.";
    const init: ImportApiErrorInit = {
      status,
      code,
      message: this.redact(`${label} returned ${status} ${code}: ${message}`),
      retryable: typeof envelope.retryable === "boolean" ? envelope.retryable : RETRYABLE_STATUSES.has(status),
      requestId: typeof envelope.requestId === "string" ? this.redact(envelope.requestId) : null,
      details:
        envelope.details && typeof envelope.details === "object"
          ? (this.redactDeep(envelope.details) as Record<string, unknown>)
          : null,
    };
    return status === 401 || status === 403 ? new ImportAuthError(init) : new ImportApiError(init);
  }
}
