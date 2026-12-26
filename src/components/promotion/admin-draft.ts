// Draft state of the Co-Host Promotion Mode form (STR-034). Schema-free: it reaches the browser.
import { clearDraft, DRAFT_PREFIX, readDraft, readDraftMeta, writeDraft } from "@/components/catalog/admin/draft-storage";
import type { PromotionSettings } from "@/modules/promotion/deck-service";

export interface Range {
  min: number;
  max: number;
}

export interface Bounds {
  slide: Range;
  comment: Range;
}

/** Numbers stay as typed, so nothing is ever clamped or rewritten under the cursor. */
export interface Draft {
  slideDuration: string;
  commentSeconds: string;
  rotateComments: boolean;
  pinned: string[];
  excluded: string[];
}

export type Override = "default" | "pinned" | "excluded";

export const draftOf = (settings: PromotionSettings): Draft => ({
  slideDuration: String(settings.rotationSettings.slideDurationSeconds),
  commentSeconds: String(settings.rotationSettings.commentRotationSeconds),
  rotateComments: settings.rotationSettings.rotateCommentsWithinSlide,
  pinned: settings.pinnedCocktailIds,
  excluded: settings.excludedCocktailIds,
});

/** Excluded ids are a set, so their order is not a change. */
export const sameDraft = (a: Draft, b: Draft) =>
  JSON.stringify({ ...a, excluded: [...a.excluded].sort() }) ===
  JSON.stringify({ ...b, excluded: [...b.excluded].sort() });

export function secondsError(value: string, { min, max }: Range): string | null {
  const number = value.trim() === "" ? NaN : Number(value);
  return Number.isInteger(number) && number >= min && number <= max
    ? null
    : `Enter a whole number from ${min} to ${max} seconds.`;
}

export const overrideOf = (draft: Draft, id: string): Override =>
  draft.pinned.includes(id) ? "pinned" : draft.excluded.includes(id) ? "excluded" : "default";

/** Never both pinned and excluded, and never twice. A newly pinned Cocktail goes last. */
export function setOverride(draft: Draft, id: string, override: Override): Draft {
  if (overrideOf(draft, id) === override) return draft;
  const pinned = draft.pinned.filter((other) => other !== id);
  const excluded = draft.excluded.filter((other) => other !== id);
  if (override === "pinned") pinned.push(id);
  if (override === "excluded") excluded.push(id);
  return { ...draft, pinned, excluded };
}

export function movePin(draft: Draft, id: string, to: number): Draft {
  const from = draft.pinned.indexOf(id);
  if (from < 0 || to < 0 || to >= draft.pinned.length || to === from) return draft;
  const pinned = draft.pinned.filter((other) => other !== id);
  pinned.splice(to, 0, id);
  return { ...draft, pinned };
}

/** The strict PUT body: no other key may be sent. Only valid drafts reach this. */
export const bodyOf = (draft: Draft, expectedUpdatedAt?: string) => ({
  rotationSettings: {
    slideDurationSeconds: Number(draft.slideDuration),
    rotateCommentsWithinSlide: draft.rotateComments,
    commentRotationSeconds: Number(draft.commentSeconds),
  },
  pinnedCocktailIds: draft.pinned,
  excludedCocktailIds: draft.excluded,
  ...(expectedUpdatedAt === undefined ? {} : { expectedUpdatedAt }),
});

/** Unsaved settings, kept for one tab. The `hb_draft:` prefix is what sign-out sweeps. */
export const SETTINGS_DRAFT_KEY = `${DRAFT_PREFIX}promotion:settings`;

export interface StoredDraft {
  draft: Draft;
  savedAt?: string;
  /** The saved settings' `updatedAt` that the edits were started from. */
  baseUpdatedAt?: string;
}

const isIds = (value: unknown): value is string[] => Array.isArray(value) && value.every((id) => typeof id === "string");
const timestamp = (value: unknown) => (typeof value === "string" && !Number.isNaN(Date.parse(value)) ? value : undefined);

/** Only the form's own fields, or null. An id in both lists stays pinned. */
export function parseDraft(value: unknown): Draft | null {
  if (!value || typeof value !== "object") return null;
  const { slideDuration, commentSeconds, rotateComments, pinned, excluded } = value as Partial<Record<keyof Draft, unknown>>;
  if (typeof slideDuration !== "string" || typeof commentSeconds !== "string" || typeof rotateComments !== "boolean") {
    return null;
  }
  if (!isIds(pinned) || !isIds(excluded)) return null;
  const kept = [...new Set(pinned)];
  return {
    slideDuration,
    commentSeconds,
    rotateComments,
    pinned: kept,
    excluded: [...new Set(excluded)].filter((id) => !kept.includes(id)),
  };
}

export function loadSettingsDraft(): StoredDraft | null {
  const draft = parseDraft(readDraft(SETTINGS_DRAFT_KEY));
  if (!draft) return null;
  const meta = readDraftMeta(SETTINGS_DRAFT_KEY);
  return { draft, savedAt: timestamp(meta?.savedAt), baseUpdatedAt: timestamp(meta?.baseUpdatedAt) };
}

/** Writes only a change, so that restoring a draft does not move the time of its last edit. */
export function storeSettingsDraft(draft: Draft, baseUpdatedAt: string): void {
  const stored = loadSettingsDraft();
  if (stored && stored.baseUpdatedAt === baseUpdatedAt && sameDraft(stored.draft, draft)) return;
  writeDraft(SETTINGS_DRAFT_KEY, draft, baseUpdatedAt);
}

export const clearSettingsDraft = () => clearDraft(SETTINGS_DRAFT_KEY);
