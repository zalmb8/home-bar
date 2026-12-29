// Pure draft rules of the inventory editor, apart from the component so unit tests can import them.
import type { IngredientResource } from "@/modules/catalog/read-service";

/**
 * Cards resumed from the draft banner hold a fetched copy that no reload refreshes. Takes the list's
 * record wherever it is not older, and returns `resumed` itself when nothing changed.
 */
export function reconcileResumed(
  resumed: readonly IngredientResource[],
  pageItems: readonly IngredientResource[],
): IngredientResource[] {
  let changed = false;
  const next = resumed.map((one) => {
    const match = pageItems.find((item) => item.id === one.id);
    // An older list response must not undo a change confirmed since it was sent.
    if (!match || match === one || Date.parse(match.updatedAt) < Date.parse(one.updatedAt)) return one;
    changed = true;
    return match;
  });
  return changed ? next : (resumed as IngredientResource[]);
}

/** After a save: fields left alone since it was sent take the server's value, edited ones are kept. */
export function keepEdits<T extends object>(current: T, submitted: T, saved: T): T {
  return Object.fromEntries(
    Object.entries(current).map(([name, value]) => {
      const field = name as keyof T;
      return [name, value === submitted[field] ? saved[field] : value];
    }),
  ) as T;
}
