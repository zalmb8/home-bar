import { describe, expect, it } from "vitest";

import { countPhrase } from "@/components/access/format";
import { describe as describeFailure, plainIssue, type Failure } from "@/components/catalog/admin/api";

describe("countPhrase", () => {
  it("uses singular and plural forms", () => {
    expect(countPhrase([1, "review"])).toBe("1 review");
    expect(countPhrase([2, "review"], [1, "hidden review"])).toBe("2 reviews and 1 hidden review");
  });

  it("leaves out zero counts", () => {
    expect(countPhrase([0, "review"], [2, "photo"])).toBe("2 photos");
    expect(countPhrase([1, "review"], [0, "hidden review"])).toBe("1 review");
    expect(countPhrase([0, "review"], [0, "photo"])).toBe("");
  });
});

describe("plainIssue", () => {
  const empty = "must be at least 1 character(s)";

  it.each(["name", "brandName"])("asks for a name when %s is empty", (field) => {
    expect(plainIssue({ field, message: empty })).toEqual({ field, message: "Enter a name" });
  });

  it("asks for a unit when a recipe item has none", () => {
    expect(plainIssue({ field: "recipeItems[0].unit", message: empty }).message).toBe("Enter a unit");
  });

  it("asks for a step when there are none", () => {
    const issue = { field: "preparationSteps", message: "Too small: expected array to have >=1 items" };
    expect(plainIssue(issue).message).toBe("Add at least one step");
  });

  it("leaves other issues as the server worded them", () => {
    for (const issue of [
      { field: "name", message: "must be at most 100 characters" },
      { field: "recipeItems[0].preparationNote", message: empty },
      { field: "preparationSteps", message: "Too big: expected array to have <=30 items" },
    ]) {
      expect(plainIssue(issue)).toEqual(issue);
    }
  });
});

describe("describe(RATE_LIMITED)", () => {
  const limited = (retryAfterSeconds: number | null): Failure => ({
    ok: false,
    status: 429,
    code: "RATE_LIMITED",
    message: "",
    details: {},
    retryAfterSeconds,
  });

  it.each([
    [1, "1 second."],
    [60, "60 seconds."],
    [null, "60 seconds."],
  ])("words a wait of %s", (seconds, wait) => {
    expect(describeFailure(limited(seconds))).toBe(`Too many requests. Try again in ${wait}`);
  });
});
