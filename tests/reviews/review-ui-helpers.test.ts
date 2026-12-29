import { describe, expect, it } from "vitest";

import { initialsOf } from "../../src/components/access/format";
import {
  countCodePoints,
  hideBody,
  isTvEligible,
  ratingAtPosition,
  ratingLabel,
  RATINGS,
  ratingValueText,
  tapRating,
} from "../../src/components/reviews/text";

describe("live code-point counter", () => {
  it("counts as the server stores: line endings, controls, trim and code points", () => {
    expect(countCodePoints("  a\r\nb\rc\x07  ")).toBe(5);
    expect(countCodePoints("🍸".repeat(1000))).toBe(1000);
    expect(countCodePoints(" \r\n ")).toBe(0);
    expect(countCodePoints("e\u0301")).toBe(1);
  });

  it("does not normalize a huge run of combining marks", () => {
    const paste = "a" + "\u0301\u0316".repeat(50_000);
    const started = performance.now();
    expect(countCodePoints(paste)).toBeGreaterThan(1000);
    expect(performance.now() - started).toBeLessThan(500);
  });
});

describe("hide request body", () => {
  it("omits an unchanged reason, clears an emptied one and replaces a changed one", () => {
    expect(hideBody("", null)).toEqual({});
    expect(hideBody(" Spam ", "Spam")).toEqual({});
    expect(hideBody("  ", "Spam")).toEqual({ reason: null });
    expect(hideBody("Spam\r\nlink", null)).toEqual({ reason: "Spam\nlink" });
  });
});

describe("star rating math", () => {
  it("sets the tapped star, and takes half back on a second tap", () => {
    expect(tapRating(null, 4)).toBe(4);
    expect(tapRating(4, 4)).toBe(3.5);
    expect(tapRating(3.5, 4)).toBe(4);
    expect(tapRating(2, 4)).toBe(4);
    expect(tapRating(1, 1)).toBe(1);
    expect(tapRating(5, 5)).toBe(4.5);
  });

  it("snaps a slide position to half steps between 1 and 5", () => {
    expect(ratingAtPosition(-30, 220)).toBe(1);
    expect(ratingAtPosition(0, 220)).toBe(1);
    expect(ratingAtPosition(45, 220)).toBe(1.5);
    expect(ratingAtPosition(154, 220)).toBe(3.5);
    expect(ratingAtPosition(155, 220)).toBe(4);
    expect(ratingAtPosition(199, 220)).toBe(5);
    expect(ratingAtPosition(400, 220)).toBe(5);
  });

  it("names every step", () => {
    expect(RATINGS.map(ratingLabel)).toEqual([
      "Poor",
      "Poor",
      "Fair",
      "Fair",
      "Good",
      "Good",
      "Great",
      "Great",
      "Superb",
    ]);
    expect(ratingValueText(null)).toBe("No rating selected");
    expect(ratingValueText(4.5)).toBe("4.5 out of 5 stars");
  });

  it("shows the TV notice only for a comment rated 4.0 or higher", () => {
    expect(isTvEligible(4, "Crisp")).toBe(true);
    expect(isTvEligible(5, "Crisp")).toBe(true);
    expect(isTvEligible(3.5, "Crisp")).toBe(false);
    expect(isTvEligible(4.5, " \r\n ")).toBe(false);
    expect(isTvEligible(null, "Crisp")).toBe(false);
  });
});

describe("rating options and initials", () => {
  it("offers nine half-star steps", () => {
    expect(RATINGS).toEqual(Array.from({ length: 9 }, (_, index) => 1 + index / 2));
  });

  it("takes whole code points for initials", () => {
    expect(initialsOf("riley guest")).toBe("RG");
    expect(initialsOf("🍸 bar")).toBe("🍸B");
    expect(initialsOf("")).toBe("?");
  });
});
