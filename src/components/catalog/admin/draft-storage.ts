// Unsaved catalog form fields, kept for one tab across a Co-Host re-sign-in. Only plain form values
// go in here: never credentials, tokens or File blobs. Every call tolerates blocked storage.

export const DRAFT_PREFIX = "hb_draft:";

export const draftKeys = {
  newCocktail: `${DRAFT_PREFIX}cocktail:new`,
  cocktail: (id: string) => `${DRAFT_PREFIX}cocktail:${id}`,
  newIngredient: `${DRAFT_PREFIX}inventory:new-ingredient`,
  ingredient: (id: string) => `${DRAFT_PREFIX}inventory:ingredient:${id}`,
  newBottle: (ingredientId: string) => `${DRAFT_PREFIX}inventory:new-bottle:${ingredientId}`,
  bottle: (id: string) => `${DRAFT_PREFIX}inventory:bottle:${id}`,
};

export function readDraft<T extends object>(key: string): Partial<T> | null {
  try {
    const value: unknown = JSON.parse(sessionStorage.getItem(key) ?? "null");
    return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Partial<T>) : null;
  } catch {
    return null;
  }
}

export function writeDraft(key: string, value: object): void {
  try {
    sessionStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Full or blocked storage only costs the draft.
  }
}

export function clearDraft(key: string): void {
  try {
    sessionStorage.removeItem(key);
  } catch {
    // Blocked storage holds no drafts.
  }
}

export function listDraftKeys(): string[] {
  try {
    return Object.keys(sessionStorage).filter((key) => key.startsWith(DRAFT_PREFIX));
  } catch {
    return [];
  }
}

export function clearAllCatalogDrafts(): void {
  listDraftKeys().forEach(clearDraft);
}
