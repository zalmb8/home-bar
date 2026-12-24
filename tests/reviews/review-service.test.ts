import { describe, expect, it, vi } from "vitest";

import { AppError } from "@/lib/http/errors";
import { normalizePlainText, parseRatingToHalfStars, retryOnConflict } from "@/modules/reviews/review-service";

const normalize = (raw: string | null | undefined, max = 1000) => normalizePlainText(raw, max, "comment");

describe("normalizePlainText", () => {
  it("normalizes line endings, strips control characters, trims and applies NFC", () => {
    expect(normalize("  Bold\r\n\x07finish  ")).toBe("Bold\nfinish");
    expect(normalize("a\rb\tc\x00\x7Fd")).toBe("a\nb\tcd");
    expect(normalize("Cafe\u0301")).toBe("Caf\u00E9");
  });

  it.each([null, undefined, "", "   ", "\n\t\u00A0", "\x07\r\n"])("stores %j as null", (raw) => {
    expect(normalize(raw)).toBeNull();
  });

  it("counts code points after normalization", () => {
    expect(normalize("🍸".repeat(1000))).toHaveLength(2000);
    expect(normalize("e\u0301".repeat(1000))).toBe("é".repeat(1000));
    expect(() => normalize("a".repeat(251), 250)).toThrowError(
      expect.objectContaining({
        status: 422,
        details: { fields: [{ field: "comment", code: "too_big", message: "Must be at most 250 characters." }] },
      }),
    );
  });

  it("refuses a long combining-mark run without normalizing it", () => {
    const hostile = "a" + "\u0301".repeat(65000) + "\u0323".repeat(65000);
    const started = performance.now();
    expect(() => normalize(hostile)).toThrowError(
      expect.objectContaining({
        status: 422,
        code: "VALIDATION_ERROR",
        details: { fields: [expect.objectContaining({ field: "comment", code: "too_big" })] },
      }),
    );
    expect(performance.now() - started).toBeLessThan(500);
  });

  it("refuses an unpaired surrogate", () => {
    expect(() => normalize("a\ud800b")).toThrowError(
      expect.objectContaining({
        status: 422,
        code: "VALIDATION_ERROR",
        details: { fields: [expect.objectContaining({ field: "comment", code: "invalid_value" })] },
      }),
    );
  });
});

describe("parseRatingToHalfStars", () => {
  it.each([
    [1, 2],
    [4.5, 9],
    [5, 10],
  ])("maps %d to %d half stars", (rating, halfStars) => {
    expect(parseRatingToHalfStars(rating)).toBe(halfStars);
  });

  it.each([0.5, 0, 3.3, 5.5, Number.NaN, Number.POSITIVE_INFINITY, "4.5", null, undefined])("rejects %j", (rating) => {
    expect(() => parseRatingToHalfStars(rating)).toThrowError(
      expect.objectContaining({ status: 422, code: "VALIDATION_ERROR" }),
    );
  });
});

describe("retryOnConflict", () => {
  const conflict = (code: string) => new Error("query failed", { cause: Object.assign(new Error(code), { code }) });

  it.each(["40001", "40P01"])("retries %s once", async (code) => {
    const work = vi.fn().mockRejectedValueOnce(conflict(code)).mockResolvedValue("done");
    await expect(retryOnConflict(work)).resolves.toBe("done");
    expect(work).toHaveBeenCalledTimes(2);
  });

  it("answers a retryable 503 when the retry also conflicts", async () => {
    const work = vi.fn().mockRejectedValue(conflict("40P01"));
    const error = await retryOnConflict(work).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(AppError);
    expect(error).toMatchObject({ status: 503, code: "SERVICE_UNAVAILABLE", retryable: true });
    expect(work).toHaveBeenCalledTimes(2);
  });

  it("does not retry other errors", async () => {
    const work = vi.fn().mockRejectedValue(conflict("23505"));
    await expect(retryOnConflict(work)).rejects.toThrow("query failed");
    expect(work).toHaveBeenCalledTimes(1);
  });
});
