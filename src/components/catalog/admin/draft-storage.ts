// Shared sessionStorage draft storage for unsaved form fields in the catalog, review and Promotion Mode
// admin forms, kept for one tab across a guest or Co-Host sign-in and tab navigation. Only plain form
// values go in here: never credentials, tokens or File blobs. Every call tolerates blocked storage.

export const DRAFT_PREFIX = "hb_draft:";

export const draftKeys = {
  newCocktail: `${DRAFT_PREFIX}cocktail:new`,
  cocktail: (id: string) => `${DRAFT_PREFIX}cocktail:${id}`,
  newIngredient: `${DRAFT_PREFIX}inventory:new-ingredient`,
  ingredient: (id: string) => `${DRAFT_PREFIX}inventory:ingredient:${id}`,
  newBottle: (ingredientId: string) => `${DRAFT_PREFIX}inventory:new-bottle:${ingredientId}`,
  bottle: (id: string) => `${DRAFT_PREFIX}inventory:bottle:${id}`,
};

/** Kept beside the form fields, so drafts written before it existed still read the same. */
export interface DraftMeta {
  /** When the fields last changed. */
  savedAt?: string;
  /** The server record's `updatedAt` that the draft was started from. */
  baseUpdatedAt?: string;
  /** The `userProfileId` that wrote the draft. Only review drafts record one (#263). */
  authorId?: string;
}

const META = "$meta";

function stored(key: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(sessionStorage.getItem(key) ?? "null");
    return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export function readDraft<T extends object>(key: string): Partial<T> | null {
  const value = stored(key);
  if (value) delete value[META];
  return value as Partial<T> | null;
}

export function readDraftMeta(key: string): DraftMeta {
  return (stored(key)?.[META] as DraftMeta | undefined) ?? {};
}

export function writeDraft(key: string, value: object, baseUpdatedAt?: string, authorId?: string): void {
  try {
    const meta: DraftMeta = { savedAt: new Date().toISOString(), baseUpdatedAt, authorId };
    sessionStorage.setItem(key, JSON.stringify({ ...value, [META]: meta }));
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

let wipes = 0;

/** Changes with every wipe, so work started before one knows not to write a draft back. */
export const draftWipes = () => wipes;

export function clearAllCatalogDrafts(): void {
  wipes++;
  listDraftKeys().forEach(clearDraft);
}
