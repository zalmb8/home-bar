// VER-002 T4 and T5.
import { beforeAll, describe, expect, it, vi } from "vitest";
import { z } from "zod";

import { resetEnvForTest } from "@/env";
import * as crypto from "@/modules/access/crypto";

const NOW = 1_797_630_300;
const anything = z.unknown();

beforeAll(() => {
  const env = {
    DATABASE_URL: "postgresql://unused:unused@127.0.0.1:1/unused",
    APP_ENV: "test",
    APP_ORIGIN: "http://127.0.0.1:3000",
    APP_SIGNING_SECRET: "22".repeat(32),
    GOOGLE_CLIENT_ID: "test-client",
    GOOGLE_CLIENT_SECRET: "test-secret",
  };
  for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
  resetEnvForTest();
});

const guestPass = (extra: Partial<crypto.GuestPassPayload> = {}): crypto.GuestPassPayload => ({
  v: 1,
  ep: 3,
  iat: NOW,
  exp: NOW + 86_400,
  src: "qr",
  ...extra,
});
const rollingQr = (extra: Partial<crypto.RollingQrPayload> = {}): crypto.RollingQrPayload => ({
  v: 1,
  ep: 3,
  dsid: "display",
  iat: NOW,
  exp: NOW + 2700,
  cid: null,
  ...extra,
});
const invite = (ttl: number): crypto.InviteLinkPayload => ({ v: 1, ep: 3, iat: NOW, exp: NOW + ttl });
const oidc = (ttl: number): crypto.OidcTxPayload => ({
  v: 1,
  state: "s",
  nonce: "n",
  codeVerifier: "c",
  returnTo: "/",
  iat: NOW,
  exp: NOW + ttl,
});

/** Flips the lowest bit of one character of one segment. */
function flip(token: string, segment: number, index: number): string {
  const parts = token.split(".");
  const chars = [...parts[segment]!];
  chars[index] = String.fromCharCode(chars[index]!.charCodeAt(0) ^ 1);
  parts[segment] = chars.join("");
  return parts.join(".");
}

describe("T4: HKDF subkeys and compact tokens", () => {
  it("derives 7 distinct 32-byte subkeys and rejects a short secret", () => {
    const subkeys = Object.values(crypto.deriveSubkeys());
    expect(subkeys).toHaveLength(7);
    expect(subkeys.every((key) => key.length === 32)).toBe(true);
    expect(new Set(subkeys.map((key) => key.toString("hex"))).size).toBe(7);
    expect(() => crypto.deriveSubkeys(Buffer.alloc(31))).toThrow(/32 bytes/);
  });

  it("round-trips each token type", () => {
    const pass = guestPass();
    expect(crypto.verifyGuestPassToken(crypto.signGuestPassToken(pass), 3, NOW)).toEqual({ valid: true, payload: pass });
    expect(crypto.verifyInviteLinkToken(crypto.signInviteLinkToken(invite(3600)), 3, NOW).valid).toBe(true);
    expect(crypto.verifyRollingQrToken(crypto.signRollingQrToken(rollingQr()), 3, NOW).valid).toBe(true);
    expect(crypto.verifyOidcTxToken(crypto.signOidcTxToken(oidc(600)), NOW).valid).toBe(true);
  });

  const signed: [crypto.TokenPrefix, crypto.SubkeyPurpose][] = [
    ["gp1", "guest-pass"],
    ["inv1", "invite-link"],
    ["qr1", "rolling-qr"],
    ["otx1", "oidc-tx"],
    ["pq1", "printed-code"],
  ];

  it.each(signed)("rejects a %s token under every other subkey", (prefix, purpose) => {
    const token = crypto.signCompactToken(prefix, { v: 1 }, purpose);
    expect(crypto.verifyCompactToken(token, prefix, purpose, anything).valid).toBe(true);
    for (const other of crypto.SUBKEY_PURPOSES.filter((candidate) => candidate !== purpose)) {
      expect(crypto.verifyCompactToken(token, prefix, other, anything)).toEqual({
        valid: false,
        reason: "invalid_signature",
      });
    }
  });

  it("rejects a guest pass presented to the other verifiers", () => {
    const token = crypto.signGuestPassToken(guestPass());
    for (const result of [
      crypto.verifyInviteLinkToken(token, 3, NOW),
      crypto.verifyRollingQrToken(token, 3, NOW),
      crypto.verifyOidcTxToken(token, NOW),
    ]) {
      expect(result).toEqual({ valid: false, reason: "invalid_signature" });
    }
  });

  it("rejects bit flips, truncation and malformed input without throwing", () => {
    const token = crypto.signGuestPassToken(guestPass());
    const bad = [token.slice(0, -1), `${token}.x`, "", "gp1", "gp1..", "gp1.!!!.é"];
    for (const segment of [0, 1, 2]) {
      for (let i = 0; i < token.split(".")[segment]!.length; i++) bad.push(flip(token, segment, i));
    }
    for (const candidate of bad) {
      expect(crypto.verifyGuestPassToken(candidate, 3, NOW)).toEqual({ valid: false, reason: "invalid_signature" });
    }
  });

  it("rejects an authentic token with the wrong shape", () => {
    for (const payload of [{ ...guestPass(), v: 2 }, { ...guestPass(), extra: true }, { v: 1 }]) {
      const token = crypto.signCompactToken("gp1", payload, "guest-pass");
      expect(crypto.verifyGuestPassToken(token, 3, NOW)).toEqual({ valid: false, reason: "invalid_payload" });
    }
  });

  it("enforces the TTL bounds even when the MAC is valid", () => {
    const rejected = { valid: false, reason: "invalid_payload" };
    const pass = (exp: number) => crypto.signGuestPassToken(guestPass({ exp }));
    expect(crypto.verifyGuestPassToken(pass(NOW + 90_000), 3, NOW)).toEqual(rejected);
    expect(crypto.verifyGuestPassToken(pass(NOW), 3, NOW - 1)).toEqual(rejected);
    const qr = crypto.signRollingQrToken(rollingQr({ exp: NOW + 3601 }));
    expect(crypto.verifyRollingQrToken(qr, 3, NOW)).toEqual(rejected);
    for (const ttl of [3599, 604_801]) {
      expect(crypto.verifyInviteLinkToken(crypto.signInviteLinkToken(invite(ttl)), 3, NOW)).toEqual(rejected);
    }
    for (const ttl of [599, 601]) {
      expect(crypto.verifyOidcTxToken(crypto.signOidcTxToken(oidc(ttl)), NOW)).toEqual(rejected);
    }
  });

  it("separates expiry from epoch revocation", () => {
    const token = crypto.signGuestPassToken(guestPass());
    expect(crypto.verifyGuestPassToken(token, 3, NOW + 86_400)).toMatchObject({ valid: false, reason: "expired" });
    expect(crypto.verifyGuestPassToken(token, 4, NOW)).toMatchObject({ valid: false, reason: "epoch_mismatch" });
  });

  it("computes the 1350s bucket", () => {
    expect(crypto.computeRollingQrBucket(1_797_630_300)).toEqual({
      bucketId: 1_331_578,
      iat: 1_797_630_300,
      exp: 1_797_633_000,
    });
    expect(crypto.computeRollingQrBucket(1_797_631_649).bucketId).toBe(1_331_578);
    expect(crypto.computeRollingQrBucket(1_797_631_650).bucketId).toBe(1_331_579);
  });
});

describe("T5: codes, AEAD and API tokens", () => {
  it("generates grouped codes from the 31-character alphabet", () => {
    expect(crypto.UNAMBIGUOUS_ALPHABET).toHaveLength(31);
    expect(crypto.UNAMBIGUOUS_ALPHABET).not.toMatch(/[01OIL]/);
    const shape = new RegExp(`^[${crypto.UNAMBIGUOUS_ALPHABET}]{4}-[${crypto.UNAMBIGUOUS_ALPHABET}]{4}$`);
    for (let i = 0; i < 100; i++) expect(crypto.generateUnambiguousCode()).toMatch(shape);
  });

  it("canonicalizes House Codes and Pairing Codes", () => {
    expect(crypto.canonicalizeHouseCode("  negroni-2026 ")).toBe("NEGRONI-2026");
    expect(crypto.canonicalizeHouseCode("cafe\u0301")).toBe("CAF\u00c9");
    expect(crypto.normalizePairingCode(" k7m2 - p9qx\t")).toBe("K7M2-P9QX");
    for (const bad of ["K7M2P9Q", "K7M2P9QXA", "K7M2P9Q0", ""]) {
      expect(() => crypto.normalizePairingCode(bad)).toThrow(expect.objectContaining({ code: "VALIDATION_ERROR" }));
    }
  });

  it("canonicalizes every code point idempotently (#45)", () => {
    const unstable: number[] = [];
    for (let point = 0; point <= 0x10ffff; point++) {
      if (point >= 0xd800 && point <= 0xdfff) continue;
      const once = crypto.canonicalizeHouseCode(String.fromCodePoint(point));
      if (crypto.canonicalizeHouseCode(once) !== once) unstable.push(point);
    }
    expect(unstable).toEqual([]);
  });

  it("refuses a lone surrogate but not a pair (#45)", () => {
    for (const bad of ["negroni-\ud800", "\udc00negroni", "a\udc00\ud800b"]) {
      expect(() => crypto.canonicalizeHouseCode(bad)).toThrow(expect.objectContaining({ code: "VALIDATION_ERROR" }));
    }
    expect(crypto.canonicalizeHouseCode("negroni \u{1F378}")).toBe("NEGRONI \u{1F378}");
  });

  it("hashes with salted scrypt and verifies only the same canonical code", async () => {
    const canonical = crypto.canonicalizeHouseCode("  negroni-2026  ");
    const [first, second] = await Promise.all([crypto.hashHouseCode(canonical), crypto.hashHouseCode(canonical)]);
    expect(first).toMatch(/^\$scrypt\$N=16384,r=8,p=1\$[A-Za-z0-9+/]{22}\$[A-Za-z0-9+/]{43}$/);
    expect(first).not.toBe(second);
    await expect(crypto.verifyHouseCode("NEGRONI-2026", first)).resolves.toBe(true);
    await expect(crypto.verifyHouseCode("WRONG", first)).resolves.toBe(false);
    for (const stored of ["", "$argon2id$v=19$x", first.replace("N=16384", "N=2"), first.slice(0, -1)]) {
      await expect(crypto.verifyHouseCode("NEGRONI-2026", stored)).resolves.toBe(false);
    }
  });

  const aead = [
    ["House Code", crypto.encryptHouseCode, crypto.decryptHouseCode, crypto.openPairingHandoff],
    ["pairing handoff", crypto.sealPairingHandoff, crypto.openPairingHandoff, crypto.decryptHouseCode],
  ] as const;

  it.each(aead)("round-trips and protects the %s ciphertext", (_name, seal, open, openOther) => {
    const { ciphertext, nonce } = seal("NEGRONI-2026");
    expect(nonce).toHaveLength(12);
    expect(ciphertext).toHaveLength("NEGRONI-2026".length + 16);
    expect(open(ciphertext, nonce)).toBe("NEGRONI-2026");

    const tamper = (bytes: Buffer, at: number) => {
      const copy = Buffer.from(bytes);
      copy[at]! ^= 1;
      return copy;
    };
    const failures = [
      () => open(tamper(ciphertext, ciphertext.length - 1), nonce),
      () => open(tamper(ciphertext, 0), nonce),
      () => open(ciphertext, tamper(nonce, 0)),
      () => open(ciphertext.subarray(0, 8), nonce),
      () => openOther(ciphertext, nonce),
    ];
    for (const failure of failures) expect(failure).toThrow(crypto.CryptoDecryptionError);
    expect(failures[0]).toThrow(expect.objectContaining({ status: 503, code: "SERVICE_UNAVAILABLE" }));
  });

  it("generates 100 distinct, well-formed API tokens", () => {
    const tokens = Array.from({ length: 100 }, () => crypto.generateApiToken());
    for (const { rawToken, tokenPrefix, maskedToken, tokenHash } of tokens) {
      expect(rawToken).toHaveLength(59);
      expect(rawToken).toMatch(/^hb_tok_[0-9A-Za-z]{8}_[A-Za-z0-9_-]{43}$/);
      expect(crypto.isValidApiTokenFormat(rawToken)).toBe(true);
      expect(rawToken.slice(7, 15)).toBe(tokenPrefix);
      expect(Buffer.from(rawToken.slice(16), "base64url")).toHaveLength(32);
      expect(maskedToken).toBe(`hb_tok_${tokenPrefix}\u2026`);
      expect(tokenHash).toEqual(crypto.sha256Bytes(rawToken));
      expect(tokenHash).toHaveLength(32);
    }
    expect(new Set(tokens.map((token) => token.tokenHash.toString("hex"))).size).toBe(100);
    const good = tokens[0]!.rawToken;
    for (const bad of [good.slice(0, -1), `${good}a`, ` ${good}`, good.replace("hb_tok_", "hb_key_")]) {
      expect(crypto.isValidApiTokenFormat(bad)).toBe(false);
    }
  });

  it("generates opaque tokens and compares in constant-time helpers", () => {
    expect(crypto.generateOpaqueToken()).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(crypto.timingSafeEqualString("abc", "abc")).toBe(true);
    expect(crypto.timingSafeEqualString("abc", "abcd")).toBe(false);
    expect(crypto.timingSafeEqualBytes(Buffer.from("a"), Buffer.from("ab"))).toBe(false);
  });
});
