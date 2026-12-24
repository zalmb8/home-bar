import { describe, expect, it } from "vitest";

import { countJpegScans } from "@/modules/media/jpeg-scans";

import { progressiveJpeg, withDecoys, withScans } from "./jpeg-fixtures";

const hex = (value: string) => Buffer.from(value.replace(/ /g, ""), "hex");

describe("JPEG scan counting (RES-1)", () => {
  it("counts real scans and ignores markers in metadata and after EOI", async () => {
    const jpeg = await progressiveJpeg();
    const scans = countJpegScans(jpeg);
    expect(scans).toBeGreaterThan(1);
    expect(countJpegScans(withDecoys(jpeg))).toBe(scans);
    expect(countJpegScans(withScans(jpeg, 101))).toBe(101);
  });

  it.each([
    ["fill bytes", "ffd8 ffffffda 0002 ffd9", 1],
    ["stuffed and restart bytes", "ffd8 ffda 0002 11 ff00 22 ffd0 33 ffda 0002 ffd9", 2],
    ["TEM", "ffd8 ff01 ffda 0002 ffd9", 1],
    ["a reserved marker before a fake length", "ffd8 ff02 ffff ffda 0002 ffda 0002 ffd9", 2],
    ["the last reserved marker", "ffd8 ffbf ffff ffda 0002 ffd9", 1],
    ["stray bytes before a marker", "ffd8 1234 ffda 0002 ffd9", 1],
    ["a length below 2", "ffd8 fffe 0000 ffda 0002 ffd9", 1],
    ["a length past the end", "ffd8 ffe1 ffff ffda 0002", 0],
    ["a truncated length", "ffd8 ffda 00", 0],
    ["a trailing 0xFF", "ffd8 ffff", 0],
  ])("handles %s", (_name, bytes, scans) => {
    expect(countJpegScans(hex(bytes))).toBe(scans);
  });

  it("stops once the limit is exceeded", () => {
    expect(countJpegScans(hex(`ffd8 ${"ffda0002".repeat(50)}`), 3)).toBe(4);
  });
});
