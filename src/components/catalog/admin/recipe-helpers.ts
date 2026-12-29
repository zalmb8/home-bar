// Pure helpers for the recipe editor: its form shape, row labels and where each validation issue points.
import type { FieldIssue } from "./api";

// The server's list (UNMEASURED_UNITS); importing it would pull the database schema into the bundle.
export const UNMEASURED = ["top", "rinse", "to taste", "garnish"];
export const isUnmeasured = (unit: string) => UNMEASURED.includes(unit.trim().toLowerCase());
export const UNIT_CHOICES = ["oz", "ml", "dash", "tsp", ...UNMEASURED.filter((unit) => unit !== "to taste"), "to taste"];

export interface Row {
  /** Stable React key only; never sent. */
  key: string;
  ingredientId: string;
  ingredientName: string;
  pinnedBottleId: string | null;
  quantity: string;
  unit: string;
  preparationNote: string;
  isRequired: boolean;
}

export interface Form {
  name: string;
  description: string;
  preparationSteps: string[];
  preparationNotes: string;
  attribution: string;
  baseSpirit: string;
  flavorProfiles: string[];
  tags: string[];
  recipeItems: Row[];
  /** Typed into a chip field but not yet added; kept so the draft holds it. */
  pendingFlavor: string;
  pendingTag: string;
}

const capitalized = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

/** The bold amount of a recipe row: "1.5 oz", or "Top" for a unit that needs no quantity. */
export function amountLabel(quantity: string, unit: string): string {
  const trimmed = unit.trim();
  if (quantity.trim()) return `${quantity.trim()} ${trimmed}`.trim();
  if (isUnmeasured(trimmed)) return capitalized(trimmed.toLowerCase());
  return `— ${trimmed}`.trim();
}

const count = (n: number, noun: string) => (n ? `${n} ${noun}${n === 1 ? "" : "s"}` : "");

export function detailsSummary(form: Pick<Form, "baseSpirit" | "flavorProfiles" | "tags">): string {
  const parts = [
    capitalized(form.baseSpirit.trim()),
    count(form.flavorProfiles.length, "flavor"),
    count(form.tags.length, "tag"),
  ].filter(Boolean);
  return parts.join(" · ") || "Base spirit, flavors, tags, notes, attribution";
}

export const DETAILS_FIELDS = ["baseSpirit", "flavorProfiles", "tags", "preparationNotes", "attribution"] as const;

const LABELS: Record<string, string> = {
  name: "Name",
  description: "Description",
  recipeItems: "Ingredients",
  preparationSteps: "Steps",
  baseSpirit: "Base spirit",
  flavorProfiles: "Flavor profiles",
  tags: "Tags",
  preparationNotes: "Preparation notes",
  attribution: "Attribution",
};
/** The order the fields appear on screen. */
const ORDER = Object.keys(LABELS);

/** A validation issue tied to the value it was raised against, so it follows its row and clears on edit. */
export interface StoredIssue {
  field: string;
  message: string;
  rowKey?: string;
  step?: number;
  sub?: string;
  was: string;
}

function valueOf(form: Form, issue: Omit<StoredIssue, "was">): string {
  if (issue.rowKey !== undefined) {
    const row = form.recipeItems.find((other) => other.key === issue.rowKey);
    if (!row) return "";
    // A quantity is only wrong together with its unit.
    if (issue.sub === "quantity") return JSON.stringify([row.quantity, row.unit]);
    return JSON.stringify(issue.sub ? row[issue.sub as keyof Row] : row);
  }
  if (issue.step !== undefined) return JSON.stringify(form.preparationSteps[issue.step]);
  if (issue.field === "recipeItems") return JSON.stringify(form.recipeItems.length);
  if (issue.field === "flavorProfiles") return JSON.stringify([form.flavorProfiles, form.pendingFlavor]);
  if (issue.field === "tags") return JSON.stringify([form.tags, form.pendingTag]);
  return JSON.stringify(form[issue.field as keyof Form]) ?? "";
}

/**
 * Turns `{field: "recipeItems[1].unit"}` into an issue that remembers its row. Returns null for a field
 * the editor does not show. The server numbers only the non-blank steps, which are all that are sent.
 */
export function storeIssue(form: Form, { field, message }: FieldIssue): StoredIssue | null {
  const match = /^([A-Za-z]+)(?:\[(\d+)\])?(?:\.([A-Za-z]+))?/.exec(field);
  const [, name, index, sub] = match ?? [];
  if (!name || !(name in LABELS)) return null;
  let issue: Omit<StoredIssue, "was"> = { field: name, message };
  if (name === "recipeItems" && index !== undefined) {
    const row = form.recipeItems[Number(index)];
    if (row) issue = { field: name, message, rowKey: row.key, sub };
  } else if (name === "preparationSteps" && index !== undefined) {
    const sent = form.preparationSteps.flatMap((step, at) => (step.trim() ? [at] : []));
    issue = { field: name, message, step: sent[Number(index)] ?? Number(index) };
  }
  return { ...issue, was: valueOf(form, issue) };
}

export interface ShownIssue {
  /** The control it points at: "name", "recipeItems[1]", "preparationSteps[0]". */
  target: string;
  /** The part of a recipe row that is wrong. */
  sub?: string;
  label: string;
  message: string;
}

/** The issues still unfixed, in screen order, addressed by where their rows are now. */
export function shownIssues(form: Form, stored: StoredIssue[]): ShownIssue[] {
  return stored
    .flatMap((issue) => {
      if (valueOf(form, issue) !== issue.was) return [];
      let target = issue.field;
      let label = LABELS[issue.field]!;
      let at = 0;
      if (issue.rowKey !== undefined) {
        at = form.recipeItems.findIndex((row) => row.key === issue.rowKey);
        if (at < 0) return [];
        target = `recipeItems[${at}]`;
        label = `Ingredient ${at + 1}`;
      } else if (issue.step !== undefined) {
        at = issue.step;
        target = `preparationSteps[${at}]`;
        label = `Step ${at + 1}`;
      }
      return [{ target, sub: issue.sub, label, message: issue.message, rank: ORDER.indexOf(issue.field) * 1000 + at }];
    })
    .sort((a, b) => a.rank - b.rank)
    .map(({ target, sub, label, message }) => ({ target, sub, label, message }));
}
