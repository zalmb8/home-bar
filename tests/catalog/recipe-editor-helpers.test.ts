import { describe, expect, it } from "vitest";

import {
  amountLabel,
  detailsSummary,
  shownIssues,
  storeIssue,
  type Form,
  type Row,
} from "@/components/catalog/admin/recipe-helpers";

const row = (key: string, patch: Partial<Row> = {}): Row => ({
  key,
  ingredientId: key,
  ingredientName: key,
  pinnedBottleId: null,
  quantity: "",
  unit: "oz",
  preparationNote: "",
  isRequired: true,
  ...patch,
});

const form = (patch: Partial<Form> = {}): Form => ({
  name: "",
  description: "",
  preparationSteps: [""],
  preparationNotes: "",
  attribution: "",
  baseSpirit: "",
  flavorProfiles: [],
  tags: [],
  recipeItems: [],
  pendingFlavor: "",
  pendingTag: "",
  ...patch,
});

describe("amountLabel", () => {
  it("shows the quantity and unit, or a capitalized unmeasured unit", () => {
    expect(amountLabel("1.5", "oz")).toBe("1.5 oz");
    expect(amountLabel("", "to taste")).toBe("To taste");
    expect(amountLabel("", "oz")).toBe("— oz");
  });
});

describe("detailsSummary", () => {
  it("counts what is filled in, and otherwise names what is inside", () => {
    expect(detailsSummary(form({ baseSpirit: "gin", flavorProfiles: ["a", "b"], tags: ["c"] }))).toBe(
      "Gin · 2 flavors · 1 tag",
    );
    expect(detailsSummary(form())).toBe("Base spirit, flavors, tags, notes, attribution");
  });
});

describe("issues", () => {
  const two = () => form({ recipeItems: [row("a", { quantity: "1" }), row("b")] });
  const stored = (of: Form, ...fields: string[]) => fields.flatMap((field) => storeIssue(of, { field, message: "Bad" }) ?? []);

  it("lists them in screen order", () => {
    const of = two();
    const issues = stored(of, "attribution", "preparationSteps", "recipeItems[1].quantity", "name");
    expect(shownIssues(of, issues).map((issue) => issue.label)).toEqual(["Name", "Ingredient 2", "Steps", "Attribution"]);
  });

  it("follows a row that moves and drops one that is removed", () => {
    const of = two();
    const issues = stored(of, "recipeItems[1].quantity");
    const swapped = { ...of, recipeItems: [of.recipeItems[1]!, of.recipeItems[0]!] };
    expect(shownIssues(swapped, issues)[0]?.target).toBe("recipeItems[0]");
    expect(shownIssues({ ...of, recipeItems: [of.recipeItems[0]!] }, issues)).toEqual([]);
  });

  it("clears once the value changes, the unit included for a quantity", () => {
    const of = two();
    const issues = stored(of, "recipeItems[1].quantity", "name");
    const fixed = { ...of, name: "Sour", recipeItems: [of.recipeItems[0]!, row("b", { unit: "top" })] };
    expect(shownIssues(fixed, issues)).toEqual([]);
  });

  it("maps the server's step number past blank steps, which are not sent", () => {
    const of = form({ preparationSteps: ["", "Stir", "x".repeat(501)] });
    expect(shownIssues(of, stored(of, "preparationSteps[1]"))[0]?.target).toBe("preparationSteps[2]");
  });

  it("leaves a field the editor does not show to the general message", () => {
    expect(storeIssue(form(), { field: "body", message: "Bad" })).toBeNull();
  });
});
