import { describe, expect, it } from "vitest";

import { keepEdits, reconcileResumed } from "../../src/components/catalog/admin/inventory-draft-helpers";
import type { IngredientResource } from "../../src/modules/catalog/read-service";

const record = (id: string, updatedAt: string, name = id) => ({ id, updatedAt, name }) as IngredientResource;

const OLD = "2026-01-01T00:00:00.000Z";
const NEW = "2026-01-02T00:00:00.000Z";

describe("reconcileResumed (DI-N1)", () => {
  it("takes a newer record from the page", () => {
    const fresh = record("a", NEW, "fresh");
    expect(reconcileResumed([record("a", OLD)], [fresh])).toEqual([fresh]);
  });

  it("takes an equally old record from the page", () => {
    const fresh = record("a", OLD, "fresh");
    expect(reconcileResumed([record("a", OLD)], [fresh])[0]).toBe(fresh);
  });

  it("takes the page's record when either timestamp cannot be read", () => {
    const fresh = record("a", "not a date", "fresh");
    expect(reconcileResumed([record("a", NEW)], [fresh])[0]).toBe(fresh);
    const dated = record("a", OLD, "dated");
    expect(reconcileResumed([record("a", "not a date")], [dated])[0]).toBe(dated);
  });

  it("refuses an older snapshot, returning the same array", () => {
    const resumed = [record("a", NEW, "local change")];
    expect(reconcileResumed(resumed, [record("a", OLD)])).toBe(resumed);
  });

  it("returns the same array when nothing changed", () => {
    const one = record("a", OLD);
    const resumed = [one, record("b", OLD)];
    expect(reconcileResumed(resumed, [one, record("c", NEW)])).toBe(resumed);
    expect(reconcileResumed(resumed, [])).toBe(resumed);
  });

  it("keeps cards the page does not hold, in order", () => {
    const [a, b] = [record("a", OLD), record("b", OLD)];
    const fresh = record("b", NEW);
    expect(reconcileResumed([a, b], [fresh])).toEqual([a, fresh]);
  });
});

describe("keepEdits (DI-N2)", () => {
  const submitted = { name: " Gin ", note: "dry" };
  const saved = { name: "Gin", note: "dry" };

  it("takes the server's value for fields left alone since they were sent", () => {
    expect(keepEdits(submitted, submitted, saved)).toEqual(saved);
  });

  it("keeps fields edited since they were sent, beside the server's values for the rest", () => {
    expect(keepEdits({ name: " Gin ", note: "typed" }, submitted, saved)).toEqual({ name: "Gin", note: "typed" });
  });

  it("equals the saved record when the edit matches what the server stored", () => {
    expect(keepEdits({ name: "Gin", note: "dry" }, submitted, saved)).toEqual(saved);
  });
});
