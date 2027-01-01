// CMP-001 cryptographic primitives (ADR-002 §1, §5.2; DOM-001 §3; DOM-002 §2). Nothing here logs,
// and nothing reads the environment at import time.
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  hkdfSync,
  randomBytes,
  randomInt,
  scrypt,
  timingSafeEqual,
  type ScryptOptions,
} from "node:crypto";
import { z } from "zod";

import { getEnv } from "@/env";
import { ServiceUnavailableError, validationError } from "@/lib/http/errors";

export const SUBKEY_PURPOSES = [
  "oidc-tx",
  "guest-pass",
  "invite-link",
  "rolling-qr",
  "house-code-aead",
  "pairing-handoff",
  "printed-code",
] as const;
export type SubkeyPurpose = (typeof SUBKEY_PURPOSES)[number];

const HKDF_SALT = Buffer.from("home-bar-hkdf-v1", "utf8");
const KEY_BYTES = 32;

// Keyed by the secret Buffer itself, so a reloaded environment derives afresh.
const subkeyCache = new WeakMap<Buffer, Readonly<Record<SubkeyPurpose, Buffer>>>();

export function deriveSubkeys(
  masterKey: Buffer = getEnv().APP_SIGNING_SECRET_BYTES,
): Readonly<Record<SubkeyPurpose, Buffer>> {
  let subkeys = subkeyCache.get(masterKey);
  if (!subkeys) {
    if (masterKey.length < KEY_BYTES) throw new Error("APP_SIGNING_SECRET must decode to at least 32 bytes");
    subkeys = Object.fromEntries(
      SUBKEY_PURPOSES.map((purpose) => [
        purpose,
        Buffer.from(hkdfSync("sha256", masterKey, HKDF_SALT, Buffer.from(purpose, "utf8"), KEY_BYTES)),
      ]),
    ) as Record<SubkeyPurpose, Buffer>;
    subkeyCache.set(masterKey, subkeys);
  }
  return subkeys;
}

// Digests and constant-time comparison.

export function sha256Bytes(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

export function timingSafeEqualBytes(a: Buffer, b: Buffer): boolean {
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Compares digests, so neither the content nor the length of either input affects the timing. */
export function timingSafeEqualString(a: string, b: string): boolean {
  return timingSafeEqual(sha256Bytes(a), sha256Bytes(b));
}

// House Codes and Pairing Codes.

/** 31 characters: no 0, O, 1, I or L. */
export const UNAMBIGUOUS_ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";
const PAIRING_CODE = new RegExp(`^[${UNAMBIGUOUS_ALPHABET}]{8}$`);

const groupCode = (code: string) => `${code.slice(0, 4)}-${code.slice(4)}`;

export function generateUnambiguousCode(): string {
  let code = "";
  for (let i = 0; i < 8; i++) code += UNAMBIGUOUS_ALPHABET[randomInt(UNAMBIGUOUS_ALPHABET.length)];
  return groupCode(code);
}

// In a `u` regex a paired surrogate is one code point, so this matches only lone ones.
const LONE_SURROGATE = /\p{Surrogate}/u;

/**
 * Length limits differ per caller, so handlers enforce them. Lone surrogates are refused: UTF-8
 * encodes every one as U+FFFD. Uppercasing can undo NFC, so it is applied again.
 */
export function canonicalizeHouseCode(raw: string): string {
  if (LONE_SURROGATE.test(raw)) {
    throw validationError([{ field: "houseCode", code: "invalid_format", message: "Invalid House Code." }]);
  }
  return raw.trim().normalize("NFC").toUpperCase().normalize("NFC");
}

export function normalizePairingCode(raw: string): string {
  const code = raw.replace(/[\s-]/g, "").toUpperCase();
  if (!PAIRING_CODE.test(code)) {
    throw validationError([{ field: "pairingCode", code: "invalid_format", message: "Invalid pairing code." }]);
  }
  return groupCode(code);
}

const SCRYPT_PARAMS = "N=16384,r=8,p=1";
const SCRYPT_OPTIONS: ScryptOptions = { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
// Only our own parameters are accepted: a stored string never chooses the cost.
const PHC_SCRYPT = new RegExp(`^\\$scrypt\\$${SCRYPT_PARAMS}\\$([A-Za-z0-9+/]{22})\\$([A-Za-z0-9+/]{43})$`);

function scryptKey(value: string, salt: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(value, salt, KEY_BYTES, SCRYPT_OPTIONS, (error, key) => (error ? reject(error) : resolve(key)));
  });
}

const unpaddedBase64 = (bytes: Buffer) => bytes.toString("base64").replace(/=+$/, "");

export async function hashHouseCode(canonical: string): Promise<string> {
  const salt = randomBytes(16);
  const key = await scryptKey(canonical, salt);
  return `$scrypt$${SCRYPT_PARAMS}$${unpaddedBase64(salt)}$${unpaddedBase64(key)}`;
}

/** False for any other format, including $argon2id$: no Argon2 binding is configured. */
export async function verifyHouseCode(canonical: string, storedHash: string): Promise<boolean> {
  const match = PHC_SCRYPT.exec(storedHash);
  if (!match) return false;
  const key = await scryptKey(canonical, Buffer.from(match[1]!, "base64"));
  return timingSafeEqualBytes(key, Buffer.from(match[2]!, "base64"));
}

// AES-256-GCM. The stored ciphertext is the encrypted bytes followed by the 16-byte tag.

const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const HOUSE_CODE_AAD = Buffer.from("home-bar:house-code:v1", "utf8");
const PAIRING_HANDOFF_AAD = Buffer.from("home-bar:pairing-handoff:v1", "utf8");

export interface Sealed {
  ciphertext: Buffer;
  nonce: Buffer;
}

export class CryptoDecryptionError extends ServiceUnavailableError {
  constructor() {
    super();
  }
}

function seal(plaintext: string, purpose: SubkeyPurpose, aad: Buffer): Sealed {
  const nonce = randomBytes(NONCE_BYTES);
  const cipher = createCipheriv("aes-256-gcm", deriveSubkeys()[purpose], nonce, { authTagLength: TAG_BYTES });
  cipher.setAAD(aad);
  const encrypted = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  return { ciphertext: Buffer.concat([encrypted, cipher.getAuthTag()]), nonce };
}

function open(ciphertext: Buffer, nonce: Buffer, purpose: SubkeyPurpose, aad: Buffer): string {
  const key = deriveSubkeys()[purpose];
  try {
    if (nonce.length !== NONCE_BYTES || ciphertext.length < TAG_BYTES) throw new CryptoDecryptionError();
    const decipher = createDecipheriv("aes-256-gcm", key, nonce, { authTagLength: TAG_BYTES });
    decipher.setAAD(aad);
    decipher.setAuthTag(ciphertext.subarray(-TAG_BYTES));
    return Buffer.concat([decipher.update(ciphertext.subarray(0, -TAG_BYTES)), decipher.final()]).toString("utf8");
  } catch {
    throw new CryptoDecryptionError();
  }
}

export const encryptHouseCode = (canonical: string): Sealed => seal(canonical, "house-code-aead", HOUSE_CODE_AAD);
export const decryptHouseCode = (ciphertext: Buffer, nonce: Buffer): string =>
  open(ciphertext, nonce, "house-code-aead", HOUSE_CODE_AAD);
export const sealPairingHandoff = (rawDisplayToken: string): Sealed =>
  seal(rawDisplayToken, "pairing-handoff", PAIRING_HANDOFF_AAD);
export const openPairingHandoff = (ciphertext: Buffer, nonce: Buffer): string =>
  open(ciphertext, nonce, "pairing-handoff", PAIRING_HANDOFF_AAD);

// Opaque tokens and API Tokens.

export function generateOpaqueToken(): string {
  return randomBytes(32).toString("base64url");
}

const BASE62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
const API_TOKEN = /^hb_tok_[0-9A-Za-z]{8}_[A-Za-z0-9_-]{43}$/;

function randomBase62(length: number): string {
  // Bytes at or above the largest multiple of 62 are redrawn, which keeps every character equally likely.
  const limit = 256 - (256 % BASE62.length);
  let out = "";
  while (out.length < length) {
    for (const byte of randomBytes(length - out.length)) {
      if (byte < limit) out += BASE62[byte % BASE62.length];
    }
  }
  return out;
}

export function generateApiToken(): {
  rawToken: string;
  tokenPrefix: string;
  maskedToken: string;
  tokenHash: Buffer;
} {
  const tokenPrefix = randomBase62(8);
  const rawToken = `hb_tok_${tokenPrefix}_${generateOpaqueToken()}`;
  return { rawToken, tokenPrefix, maskedToken: `hb_tok_${tokenPrefix}\u2026`, tokenHash: sha256Bytes(rawToken) };
}

export function isValidApiTokenFormat(raw: string): boolean {
  return API_TOKEN.test(raw);
}

// Compact signed tokens: <prefix>.<base64url(JSON)>.<base64url(HMAC-SHA256("<prefix>.<payload>"))>

export type TokenPrefix = "otx1" | "gp1" | "inv1" | "qr1" | "pq1";
export type TokenFailureReason = "invalid_signature" | "invalid_payload" | "expired" | "epoch_mismatch";
/** `payload` is present on `expired` and `epoch_mismatch`, where the token itself is authentic. */
export type TokenVerification<T> =
  | { valid: true; payload: T }
  | { valid: false; reason: TokenFailureReason; payload?: T };

const unixSeconds = z.number().int().nonnegative();
const epoch = z.number().int().positive();
const nonEmpty = z.string().min(1);

const oidcTxSchema = z.strictObject({
  v: z.literal(1),
  state: nonEmpty,
  nonce: nonEmpty,
  codeVerifier: nonEmpty,
  returnTo: nonEmpty,
  iat: unixSeconds,
  exp: unixSeconds,
});
const guestPassSchema = z.strictObject({
  v: z.literal(1),
  ep: epoch,
  iat: unixSeconds,
  exp: unixSeconds,
  src: z.enum(["qr", "invite", "code", "print"]),
});
const inviteLinkSchema = z.strictObject({ v: z.literal(1), ep: epoch, iat: unixSeconds, exp: unixSeconds });
const rollingQrSchema = z.strictObject({
  v: z.literal(1),
  ep: epoch,
  dsid: nonEmpty,
  iat: unixSeconds,
  exp: unixSeconds,
  cid: nonEmpty.nullable(),
});
// No `iat` or `exp`: a printed code works until it is revoked or the access epoch moves.
const printedCodeSchema = z.strictObject({ v: z.literal(1), id: z.uuid(), ep: epoch });

export type OidcTxPayload = z.infer<typeof oidcTxSchema>;
export type GuestPassPayload = z.infer<typeof guestPassSchema>;
export type InviteLinkPayload = z.infer<typeof inviteLinkSchema>;
export type RollingQrPayload = z.infer<typeof rollingQrSchema>;
export type PrintedCodePayload = z.infer<typeof printedCodeSchema>;

const mac = (signingInput: string, purpose: SubkeyPurpose) =>
  createHmac("sha256", deriveSubkeys()[purpose]).update(signingInput, "utf8").digest("base64url");

export function signCompactToken(prefix: TokenPrefix, payload: object, purpose: SubkeyPurpose): string {
  const signingInput = `${prefix}.${Buffer.from(JSON.stringify(payload), "utf8").toString("base64url")}`;
  return `${signingInput}.${mac(signingInput, purpose)}`;
}

/** Signature and shape only. The per-token verifiers below add the time and epoch rules. */
export function verifyCompactToken<T>(
  token: string,
  prefix: TokenPrefix,
  purpose: SubkeyPurpose,
  schema: z.ZodType<T>,
): TokenVerification<T> {
  const segments = token.split(".");
  const [head, body, signature] = segments;
  // The encoded MACs are compared, so no alternative base64 spelling of a MAC is accepted.
  if (segments.length !== 3 || head !== prefix || !timingSafeEqualString(signature!, mac(`${head}.${body}`, purpose))) {
    return { valid: false, reason: "invalid_signature" };
  }
  let json: unknown;
  try {
    json = JSON.parse(Buffer.from(body!, "base64url").toString("utf8"));
  } catch {
    return { valid: false, reason: "invalid_payload" };
  }
  const parsed = schema.safeParse(json);
  return parsed.success ? { valid: true, payload: parsed.data } : { valid: false, reason: "invalid_payload" };
}

const nowSeconds = () => Math.floor(Date.now() / 1000);

interface Limits {
  minTtl: number;
  maxTtl: number;
  nowUnix: number;
  currentAccessEpoch?: number;
}

function checkLimits<T extends { iat: number; exp: number; ep?: number }>(
  result: TokenVerification<T>,
  { minTtl, maxTtl, nowUnix, currentAccessEpoch }: Limits,
): TokenVerification<T> {
  if (!result.valid) return result;
  const { payload } = result;
  const ttl = payload.exp - payload.iat;
  if (ttl < minTtl || ttl > maxTtl) return { valid: false, reason: "invalid_payload" };
  if (nowUnix >= payload.exp) return { valid: false, reason: "expired", payload };
  if (payload.ep !== undefined && payload.ep !== currentAccessEpoch) {
    return { valid: false, reason: "epoch_mismatch", payload };
  }
  return result;
}

export const signOidcTxToken = (payload: OidcTxPayload) => signCompactToken("otx1", payload, "oidc-tx");
export const signGuestPassToken = (payload: GuestPassPayload) => signCompactToken("gp1", payload, "guest-pass");
export const signInviteLinkToken = (payload: InviteLinkPayload) => signCompactToken("inv1", payload, "invite-link");
export const signRollingQrToken = (payload: RollingQrPayload) => signCompactToken("qr1", payload, "rolling-qr");

export function verifyOidcTxToken(token: string, nowUnix = nowSeconds()): TokenVerification<OidcTxPayload> {
  return checkLimits(verifyCompactToken(token, "otx1", "oidc-tx", oidcTxSchema), {
    minTtl: 600,
    maxTtl: 600,
    nowUnix,
  });
}

/** `expired` maps to GUEST_PASS_EXPIRED and `epoch_mismatch` to GUEST_PASS_REVOKED. */
export function verifyGuestPassToken(
  token: string,
  currentAccessEpoch: number,
  nowUnix = nowSeconds(),
): TokenVerification<GuestPassPayload> {
  return checkLimits(verifyCompactToken(token, "gp1", "guest-pass", guestPassSchema), {
    minTtl: 1,
    maxTtl: 86_400,
    nowUnix,
    currentAccessEpoch,
  });
}

export function verifyInviteLinkToken(
  token: string,
  currentAccessEpoch: number,
  nowUnix = nowSeconds(),
): TokenVerification<InviteLinkPayload> {
  return checkLimits(verifyCompactToken(token, "inv1", "invite-link", inviteLinkSchema), {
    minTtl: 3600,
    maxTtl: 604_800,
    nowUnix,
    currentAccessEpoch,
  });
}

/** The caller must also check that the display session named by `dsid` is active. */
export function verifyRollingQrToken(
  token: string,
  currentAccessEpoch: number,
  nowUnix = nowSeconds(),
): TokenVerification<RollingQrPayload> {
  return checkLimits(verifyCompactToken(token, "qr1", "rolling-qr", rollingQrSchema), {
    minTtl: 1,
    maxTtl: 3600,
    nowUnix,
    currentAccessEpoch,
  });
}

/** Deterministic: the payload is rebuilt in one key order, so a code row always yields the same token. */
export const signPrintedCodeToken = ({ id, ep }: Omit<PrintedCodePayload, "v">) =>
  signCompactToken("pq1", { v: 1, id, ep }, "printed-code");

/** No time limits. The caller must also check that the code's row exists and is not revoked. */
export function verifyPrintedCodeToken(
  token: string,
  currentAccessEpoch: number,
): TokenVerification<PrintedCodePayload> {
  const result = verifyCompactToken(token, "pq1", "printed-code", printedCodeSchema);
  if (result.valid && result.payload.ep !== currentAccessEpoch) {
    return { valid: false, reason: "epoch_mismatch", payload: result.payload };
  }
  return result;
}

const ROLLING_QR_BUCKET_SECONDS = 1350;
const ROLLING_QR_TTL_SECONDS = 2700;

export function computeRollingQrBucket(nowUnix: number): { bucketId: number; iat: number; exp: number } {
  const bucketId = Math.floor(nowUnix / ROLLING_QR_BUCKET_SECONDS);
  const iat = bucketId * ROLLING_QR_BUCKET_SECONDS;
  return { bucketId, iat, exp: iat + ROLLING_QR_TTL_SECONDS };
}
