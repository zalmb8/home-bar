import { describe, expect, it } from "vitest";

import { initialsOf } from "../../src/components/access/format";
import { countCodePoints, hideBody, RATINGS } from "../../src/components/reviews/text";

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
