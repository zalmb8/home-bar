// Pure diff of a verified manifest against a snapshot of the server (#350), in dependency order:
// Ingredients, Bottles, Cocktails, Photos. No file, network or clock access.
import type {
  ApiCocktailDetail,
  ApiCocktailPhoto,
  ApiIngredient,
  BottleCreateBody,
  BottlePatchBody,
  CocktailBody,
  IngredientCreateBody,
  IngredientPatchBody,
} from "./api-client";
import type { VerifiedPhotoFile } from "./preflight";
import {
  MAX_ALT_TEXT,
  normalizeCatalogKey,
  type CatalogManifest,
  type ManifestCocktail,
  type ManifestPhoto,
} from "./schema";
import { own, type TrackedCocktailPhotos } from "./state";

export type PlanAction = "create" | "update" | "skip";

export interface IngredientStep {
  key: string;
  name: string;
  action: PlanAction;
  id: string | null;
  createBody?: IngredientCreateBody;
  patchBody?: IngredientPatchBody;
}

export interface BottleStep {
  key: string;
  ingredientKey: string;
  label: string;
  action: PlanAction;
  id: string | null;
  createBody?: BottleCreateBody;
  patchBody?: BottlePatchBody;
}

export interface CocktailStep {
  key: string;
  name: string;
  action: PlanAction;
  id: string | null;
  manifest: ManifestCocktail;
}

export interface PlannedPhoto {
  label: string;
  file: VerifiedPhotoFile;
  /** Line endings normalized to `\n`. */
  altText: string | null;
  /** The photo the manifest wants as Hero. */
  isTarget: boolean;
  explicitHero: boolean;
  /** `blocked`: not uploaded, because it might duplicate an untracked photo. */
  action: "upload" | "matched" | "blocked";
  photoId: string | null;
  matchedBy: "state" | "altText" | null;
}

export interface GalleryStep {
  cocktailKey: string;
  name: string;
  /** In upload and gallery order. */
  photos: PlannedPhoto[];
  remote: ApiCocktailPhoto[];
  /** Whether altText matches may be written to the state file. */
  backfill: boolean;
}

export interface ImportPlan {
  createOnly: boolean;
  ingredients: IngredientStep[];
  bottles: BottleStep[];
  cocktails: CocktailStep[];
  galleries: GalleryStep[];
  warnings: string[];
}

export interface PlanInput {
  manifest: CatalogManifest;
  photos: VerifiedPhotoFile[];
  ingredients: ApiIngredient[];
  /** Existing cocktails that the manifest names, by normalized name. */
  cocktails: Map<string, ApiCocktailDetail>;
  tracked: TrackedCocktailPhotos;
  createOnly: boolean;
}

export const bottleKey = (ingredientKey: string, brandName: string): string =>
  JSON.stringify([ingredientKey, normalizeCatalogKey(brandName)]);

/** Rounds half up on the decimal digits, as PostgreSQL's numeric(8,3) does. */
export const roundQuantity = (quantity: number | null): number | null =>
  quantity === null ? null : Number(`${Math.round(Number(`${quantity}e3`))}e-3`);

/** multipart/form-data turns `\n` into `\r\n`, so both sides are compared with `\n`. */
export const normalizeAltText = (value: string | null): string | null =>
  value === null ? null : value.replace(/\r\n?/g, "\n");

const altMatchKey = (value: string | null): string => normalizeAltText(value)?.replace(/\n/g, " ").trim() ?? "";

/** The server counts the `\r\n` a multipart send produces; newlines become spaces if that would not fit. */
export function uploadAltText(value: string | null): string | null {
  const text = normalizeAltText(value);
  if (text === null) return null;
  return [...text.replace(/\n/g, "\r\n")].length <= MAX_ALT_TEXT ? text : text.replace(/\n/g, " ");
}

/** Null when an ingredient or pinned bottle has no id to reference. */
export function buildCocktailBody(
  cocktail: ManifestCocktail,
  ingredientId: (key: string) => string | null,
  bottleId: (key: string) => string | null,
): CocktailBody | null {
  const recipeItems: CocktailBody["recipeItems"] = [];
  // The sort is stable, so equal displayOrder keeps manifest order.
  for (const item of [...cocktail.recipeItems].sort((a, b) => a.displayOrder - b.displayOrder)) {
    const ingredientKey = normalizeCatalogKey(item.ingredient);
    const id = ingredientId(ingredientKey);
    const pinned = item.pinnedBottle === null ? null : bottleId(bottleKey(ingredientKey, item.pinnedBottle));
    if (id === null || (item.pinnedBottle !== null && pinned === null)) return null;
    recipeItems.push({
      ingredientId: id,
      pinnedBottleId: pinned,
      quantity: item.quantity,
      unit: item.unit,
      preparationNote: item.preparationNote,
      isRequired: item.isRequired,
      displayOrder: item.displayOrder,
    });
  }
  return {
    name: cocktail.name,
    description: cocktail.description,
    preparationSteps: cocktail.preparationSteps,
    preparationNotes: cocktail.preparationNotes,
    attribution: cocktail.attribution,
    baseSpirit: cocktail.baseSpirit,
    flavorProfiles: cocktail.flavorProfiles,
    tags: cocktail.tags,
    recipeItems,
  };
}

/** Both sides in one shape and key order, so their JSON can be compared. */
function comparable(body: CocktailBody) {
  return JSON.stringify([
    body.name,
    body.description ?? null,
    body.preparationSteps,
    body.preparationNotes ?? null,
    body.attribution ?? null,
    body.baseSpirit ?? null,
    body.flavorProfiles ?? [],
    body.tags ?? [],
    body.recipeItems.map((item) => [
      item.ingredientId,
      item.pinnedBottleId ?? null,
      roundQuantity(item.quantity ?? null),
      item.unit,
      item.preparationNote ?? null,
      item.isRequired ?? true,
      item.displayOrder,
    ]),
  ]);
}

export function cocktailDiffers(body: CocktailBody, detail: ApiCocktailDetail): boolean {
  const current: CocktailBody = {
    ...detail,
    recipeItems: [...detail.recipeItems]
      .sort((a, b) => a.displayOrder - b.displayOrder)
      .map((item) => ({ ...item, ingredientId: item.ingredient.id, pinnedBottleId: item.pinnedBottle?.id ?? null })),
  };
  return comparable(body) !== comparable(current);
}

export interface GalleryChanges {
  altText: { photoId: string; altText: string | null }[];
  /** The photo to promote; `isHero: false` is never sent. */
  heroId: string | null;
  /** The full new order, or null when it already matches. */
  order: string[] | null;
  /** Managed photos whose position changes. */
  moved: string[];
}

/** `photos` in manifest gallery order; those without a `photoId` in `remote` are left out. */
export function reconcileGallery(
  photos: Pick<PlannedPhoto, "photoId" | "altText" | "isTarget">[],
  remote: ApiCocktailPhoto[],
): GalleryChanges {
  const current = [...remote].sort((a, b) => a.displayOrder - b.displayOrder);
  const byId = new Map(current.map((photo) => [photo.id, photo]));
  const managed = photos.flatMap((photo) => {
    const found = photo.photoId === null ? undefined : byId.get(photo.photoId);
    return found ? [{ ...photo, remote: found }] : [];
  });
  const managedIds = managed.map((photo) => photo.remote.id);
  const currentIds = current.map((photo) => photo.id);
  const desired = [...managedIds, ...currentIds.filter((id) => !managedIds.includes(id))];
  const changed = desired.some((id, index) => id !== currentIds[index]);
  return {
    altText: managed
      .filter((photo) => normalizeAltText(photo.remote.altText) !== photo.altText)
      .map((photo) => ({ photoId: photo.remote.id, altText: photo.altText })),
    heroId: managed.find((photo) => photo.isTarget && !photo.remote.isHero)?.remote.id ?? null,
    order: changed ? desired : null,
    moved: changed ? managedIds.filter((id) => desired.indexOf(id) !== currentIds.indexOf(id)) : [],
  };
}

function planGallery(
  cocktail: ManifestCocktail,
  files: Map<number, VerifiedPhotoFile>,
  remote: ApiCocktailPhoto[],
  tracked: Record<string, { photoId: string }>,
): { photos: PlannedPhoto[]; backfill: boolean; blocked: number } {
  const entries = cocktail.photos
    .map((photo: ManifestPhoto, index) => ({ photo, index }))
    .sort((a, b) => a.photo.displayOrder - b.photo.displayOrder);
  const explicit = entries.some(({ photo }) => photo.isHero);
  const photos: PlannedPhoto[] = entries.map(({ photo, index }, position) => ({
    label: `${cocktail.name} photo ${index + 1}`,
    file: files.get(index)!,
    altText: normalizeAltText(photo.altText),
    isTarget: explicit ? photo.isHero : position === 0,
    explicitHero: photo.isHero,
    action: "upload",
    photoId: null,
    matchedBy: null,
  }));

  const unclaimed = new Map(remote.map((photo) => [photo.id, photo]));
  const claim = (photo: PlannedPhoto, id: string, matchedBy: "state" | "altText") => {
    unclaimed.delete(id);
    Object.assign(photo, { action: "matched", photoId: id, matchedBy });
  };
  const hasTracked = Object.values(tracked).some((entry) => unclaimed.has(entry.photoId));
  for (const photo of photos) {
    const id = own(tracked, photo.file.sha256)?.photoId;
    if (id !== undefined && unclaimed.has(id)) claim(photo, id, "state");
  }

  const manifestKeys = photos.map((photo) => altMatchKey(photo.altText));
  // Judged against the photos left after the state matches, before any altText claim.
  const remaining = [...unclaimed.values()];
  photos.forEach((photo, position) => {
    const key = manifestKeys[position]!;
    if (photo.action === "matched" || !key || manifestKeys.filter((other) => other === key).length !== 1) return;
    const found = remaining.filter((other) => altMatchKey(other.altText) === key);
    if (found.length === 1) claim(photo, found[0]!.id, "altText");
  });

  let blocked = 0;
  if (!hasTracked && unclaimed.size > 0) {
    for (const photo of photos) {
      if (photo.action !== "upload") continue;
      photo.action = "blocked";
      blocked += 1;
    }
  }
  // Recording a match while others are blocked would lift the guard on the next run.
  return { photos, backfill: blocked === 0, blocked };
}

export function buildImportPlan(input: PlanInput): ImportPlan {
  const { manifest, createOnly } = input;
  const plan: ImportPlan = { createOnly, ingredients: [], bottles: [], cocktails: [], galleries: [], warnings: [] };

  const remoteIngredients = new Map(input.ingredients.map((item) => [normalizeCatalogKey(item.name), item]));
  const ingredientIds = new Map<string, string>();
  const bottleIds = new Map<string, string>();

  for (const item of manifest.ingredients) {
    const key = normalizeCatalogKey(item.name);
    const existing = remoteIngredients.get(key);
    const hasBottles = item.bottles.length > 0;
    const step: IngredientStep = { key, name: item.name, action: "skip", id: existing?.id ?? null };
    if (!existing) {
      step.action = "create";
      step.createBody = {
        name: item.name,
        category: item.category,
        inStock: hasBottles ? false : (item.inStock ?? false),
      };
    } else {
      ingredientIds.set(key, existing.id);
      const patch: IngredientPatchBody = {};
      if (existing.name !== item.name) patch.name = item.name;
      if (existing.category !== item.category) patch.category = item.category;
      // Domain Rule 2: bottle-backed stock is derived. An omitted inStock leaves direct stock alone.
      const direct = !hasBottles && existing.bottleCount === 0;
      if (direct && item.inStock !== undefined && item.inStock !== existing.directInStock) patch.inStock = item.inStock;
      if (!createOnly && Object.keys(patch).length > 0) Object.assign(step, { action: "update", patchBody: patch });
    }
    plan.ingredients.push(step);

    const remoteBottles = new Map(
      (existing?.bottles ?? []).map((bottle) => [normalizeCatalogKey(bottle.brandName), bottle]),
    );
    for (const bottle of item.bottles) {
      const found = remoteBottles.get(normalizeCatalogKey(bottle.brandName));
      const bottleStep: BottleStep = {
        key: bottleKey(key, bottle.brandName),
        ingredientKey: key,
        label: `${item.name} / ${bottle.brandName}`,
        action: "skip",
        id: found?.id ?? null,
      };
      if (!found) {
        bottleStep.action = "create";
        bottleStep.createBody = { brandName: bottle.brandName, inStock: bottle.inStock, note: bottle.note };
      } else {
        bottleIds.set(bottleStep.key, found.id);
        const patch: BottlePatchBody = {};
        if (found.brandName !== bottle.brandName) patch.brandName = bottle.brandName;
        if (found.inStock !== bottle.inStock) patch.inStock = bottle.inStock;
        if (found.note !== bottle.note) patch.note = bottle.note;
        if (!createOnly && Object.keys(patch).length > 0) {
          Object.assign(bottleStep, { action: "update", patchBody: patch });
        }
      }
      plan.bottles.push(bottleStep);
    }
  }

  manifest.cocktails.forEach((cocktail, cocktailIndex) => {
    const key = normalizeCatalogKey(cocktail.name);
    const detail = input.cocktails.get(key);
    let action: PlanAction = "create";
    if (detail) {
      // A reference still to be created has no id, so the recipe differs.
      const body = buildCocktailBody(
        cocktail,
        (id) => ingredientIds.get(id) ?? null,
        (id) => bottleIds.get(id) ?? null,
      );
      action = !createOnly && (!body || cocktailDiffers(body, detail)) ? "update" : "skip";
    }
    plan.cocktails.push({ key, name: cocktail.name, action, id: detail?.id ?? null, manifest: cocktail });

    if (cocktail.photos.length === 0) return;
    const files = new Map(
      input.photos.filter((file) => file.cocktailIndex === cocktailIndex).map((file) => [file.photoIndex, file]),
    );
    const remote = detail?.photos ?? [];
    const gallery = planGallery(cocktail, files, remote, own(input.tracked, key) ?? {});
    if (gallery.blocked > 0) {
      plan.warnings.push(
        `${cocktail.name}: ${gallery.blocked} photo(s) not uploaded, existing gallery untracked; ` +
          "supply --state-file or unique altText to avoid duplicates",
      );
    }
    plan.galleries.push({
      cocktailKey: key,
      name: cocktail.name,
      photos: gallery.photos,
      backfill: gallery.backfill,
      remote,
    });
  });

  return plan;
}

/** The changes a live run would make after its uploads, each of which the server appends. */
function reconcileAfterUploads(gallery: GalleryStep): GalleryChanges {
  const remote = [...gallery.remote];
  let displayOrder = Math.max(-1, ...remote.map((photo) => photo.displayOrder));
  const photos = gallery.photos.map((photo, index) => {
    if (photo.action !== "upload") return photo;
    const id = `planned-${index}`;
    displayOrder += 1;
    remote.push({ id, displayOrder, altText: photo.altText, isHero: remote.length === 0 } as ApiCocktailPhoto);
    return { ...photo, photoId: id };
  });
  return reconcileGallery(photos, remote);
}

/** The dry-run report: every change, then the totals. */
export function formatPlanReport(plan: ImportPlan): string[] {
  const lines = ["Dry run: nothing was changed."];
  const section = (title: string, rows: { action: string; label: string }[]) => {
    const counts = { create: 0, update: 0, skip: 0 };
    for (const row of rows) counts[row.action as PlanAction] += 1;
    lines.push(`${title}: ${counts.create} to create, ${counts.update} to update, ${counts.skip} to skip`);
    for (const row of rows) if (row.action !== "skip") lines.push(`  ${row.action}: ${row.label}`);
  };
  section("Ingredients", plan.ingredients.map((step) => ({ action: step.action, label: step.name })));
  section("Bottles", plan.bottles);
  section("Cocktails", plan.cocktails.map((step) => ({ action: step.action, label: step.name })));

  const reordered: string[] = [];
  const photos = plan.galleries.flatMap((gallery) => {
    const changes = plan.createOnly ? null : reconcileAfterUploads(gallery);
    if (changes?.order) reordered.push(gallery.name);
    const changed = new Set([...(changes?.altText.map((p) => p.photoId) ?? []), changes?.heroId, ...(changes?.moved ?? [])]);
    return gallery.photos.map((photo) => ({
      label: photo.label,
      action: photo.action === "upload" ? "create" : photo.photoId && changed.has(photo.photoId) ? "update" : "skip",
    }));
  });
  section("Photos", photos);
  for (const name of reordered) lines.push(`  reorder gallery: ${name}`);
  for (const warning of plan.warnings) lines.push(`Warning: ${warning}`);
  return lines;
}
