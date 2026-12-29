// Runs a catalog import (#350): offline preflight, remote snapshot, plan, then either the dry-run
// report or a sequential sync. Nothing printed carries the API Token, the origin or an absolute path.
import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { open } from "node:fs/promises";

import {
  ImportApiClient,
  ImportApiError,
  ImportAuthError,
  ImportConfigError,
  loadImportClientConfig,
  redactImportSecrets,
  type ApiCocktailDetail,
  type ApiCocktailPhoto,
  type ImportClientConfig,
  type ImportSecrets,
} from "./api-client";
import {
  bottleKey,
  buildCocktailBody,
  buildImportPlan,
  formatPlanReport,
  reconcileGallery,
  uploadAltText,
  type GalleryStep,
  type ImportPlan,
  type PlannedPhoto,
} from "./planner";
import { MAX_PHOTO_BYTES, preflightCatalogManifest, type VerifiedPhotoFile } from "./preflight";
import { normalizeCatalogKey } from "./schema";
import {
  ImportStateError,
  loadImportState,
  saveImportState,
  trackedPhotosFor,
  withTrackedPhoto,
  type ImportState,
} from "./state";

export interface ImportRunOptions {
  manifestPath: string;
  photosBaseDir?: string;
  statePath: string;
  dryRun: boolean;
  createOnly: boolean;
}

export interface ImportRunDeps {
  env?: Record<string, string | undefined>;
  stdout?: (line: string) => void;
  stderr?: (line: string) => void;
  createClient?: (config: ImportClientConfig) => ImportApiClient;
}

type Category = "Ingredients" | "Bottles" | "Cocktails" | "Photos";
type Outcome = "created" | "updated" | "skipped" | "failed";

export interface ImportSummary {
  counts: Record<Category, Record<Outcome, number>>;
  failures: string[];
  warnings: string[];
}

const emptySummary = (): ImportSummary => {
  const zero = () => ({ created: 0, updated: 0, skipped: 0, failed: 0 });
  return {
    counts: { Ingredients: zero(), Bottles: zero(), Cocktails: zero(), Photos: zero() },
    failures: [],
    warnings: [],
  };
};

/** A failure of one item that did not come from the API. Its message is safe to print. */
class ItemError extends Error {}

function describeError(error: ImportApiError | ItemError): string {
  if (error instanceof ItemError) return error.message;
  const fields = Array.isArray(error.details?.fields)
    ? (error.details.fields as { field?: unknown; message?: unknown }[])
        .map((issue) => `${String(issue?.field)}: ${String(issue?.message)}`)
        .join("; ")
    : "";
  const request = error.requestId ? ` (request ${error.requestId})` : "";
  return `${error.message}${fields ? ` [${fields}]` : ""}${request}`;
}

/**
 * The client gave up on the server or the network, so every later request would fail the same way.
 * A photo that is too slow to process also answers 503, but says nothing about the next one.
 */
const isOutage = (error: unknown) =>
  error instanceof ImportApiError &&
  [0, 429, 503, 504].includes(error.status) &&
  error.details?.reason !== "image_processing_timeout";

/** Records the failure and returns null. A refused credential, an outage or anything unexpected still throws. */
async function attempt<T>(
  summary: ImportSummary,
  category: Category,
  label: string,
  work: () => Promise<T>,
): Promise<T | null> {
  try {
    return await work();
  } catch (error) {
    const perItem = error instanceof ImportApiError || error instanceof ItemError;
    if (!perItem || isOutage(error) || error instanceof ImportAuthError) throw error;
    summary.counts[category].failed += 1;
    summary.failures.push(`${category} "${label}": ${describeError(error)}`);
    return null;
  }
}

/**
 * A POST's default Idempotency-Key replays its 201 for 24 hours, even after the resource is gone.
 * A random key cannot replay.
 */
const freshKey = (scope: string) => `imp-v1-${scope}-retry-${randomUUID()}`;

async function readVerifiedPhoto(file: VerifiedPhotoFile): Promise<Buffer> {
  const changed = () => new ItemError("the file could not be read or changed after it was checked; not uploaded");
  let bytes: Buffer;
  try {
    const handle = await open(file.absolutePath, constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      const info = await handle.stat();
      if (!info.isFile() || info.size < 1 || info.size > MAX_PHOTO_BYTES) throw changed();
      // One spare byte shows a file that grew after the stat.
      const buffer = Buffer.alloc(info.size + 1);
      let length = 0;
      for (;;) {
        const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
        length += bytesRead;
        if (bytesRead === 0 || length === buffer.length) break;
      }
      bytes = buffer.subarray(0, length);
    } finally {
      await handle.close();
    }
  } catch {
    // File system errors name the absolute path.
    throw changed();
  }
  if (createHash("sha256").update(bytes).digest("hex") !== file.sha256) throw changed();
  return bytes;
}

interface Run {
  client: ImportApiClient;
  plan: ImportPlan;
  summary: ImportSummary;
  origin: string;
  statePath: string;
  state: ImportState;
  ingredientIds: Map<string, string>;
  bottleIds: Map<string, string>;
  cocktailIds: Map<string, string>;
}

/** Re-creates, once, anything whose POST answered with a resource that is not there. */
async function confirmCreated<S>(
  run: Run,
  category: "Ingredients" | "Bottles",
  created: { step: S; id: string; label: string }[],
  exists: (listing: Awaited<ReturnType<ImportApiClient["listAllIngredients"]>>, step: S, id: string) => boolean,
  recreate: (step: S) => Promise<string>,
  keep: (step: S, id: string | null) => void,
): Promise<void> {
  if (created.length === 0) return;
  let listing: Awaited<ReturnType<ImportApiClient["listAllIngredients"]>> | null = null;
  try {
    listing = await run.client.listAllIngredients();
  } catch (error) {
    if (!(error instanceof ImportApiError) || isOutage(error) || error instanceof ImportAuthError) throw error;
    run.summary.warnings.push(`new ${category.toLowerCase()} could not be verified: ${describeError(error)}`);
  }
  for (const { step, id, label } of created) {
    let confirmed: string | null = id;
    if (listing && !exists(listing, step, id)) {
      run.summary.counts[category].created -= 1;
      confirmed = await attempt(run.summary, category, label, () => recreate(step));
      if (confirmed !== null) run.summary.counts[category].created += 1;
    }
    keep(step, confirmed);
  }
}

async function syncIngredients(run: Run): Promise<void> {
  const { client, plan, summary, ingredientIds } = run;
  type Step = ImportPlan["ingredients"][number];
  const created: { step: Step; id: string; label: string }[] = [];
  for (const step of plan.ingredients) {
    if (step.id) ingredientIds.set(step.key, step.id);
    if (step.action === "skip") summary.counts.Ingredients.skipped += 1;
    else if (step.action === "update") {
      const done = await attempt(summary, "Ingredients", step.name, () =>
        client.patchIngredient(step.id!, step.patchBody!),
      );
      if (done) summary.counts.Ingredients.updated += 1;
    } else {
      const done = await attempt(summary, "Ingredients", step.name, () => client.createIngredient(step.createBody!));
      if (done) {
        summary.counts.Ingredients.created += 1;
        created.push({ step, id: done.id, label: step.name });
      }
    }
  }
  await confirmCreated<Step>(
    run,
    "Ingredients",
    created,
    (listing, step, id) => listing.some((item) => item.id === id && normalizeCatalogKey(item.name) === step.key),
    async (step) => (await client.createIngredient(step.createBody!, freshKey("ingredient"))).id,
    (step, id) => {
      if (id) ingredientIds.set(step.key, id);
    },
  );
}

async function syncBottles(run: Run): Promise<void> {
  const { client, plan, summary, ingredientIds, bottleIds } = run;
  type Step = ImportPlan["bottles"][number];
  const created: { step: Step; id: string; label: string }[] = [];
  const post = async (step: Step, key?: string) =>
    (await client.createBottle(ingredientIds.get(step.ingredientKey)!, step.createBody!, key)).bottle.id;

  for (const step of plan.bottles) {
    if (step.id) bottleIds.set(step.key, step.id);
    if (step.action === "skip") summary.counts.Bottles.skipped += 1;
    else if (step.action === "update") {
      const done = await attempt(summary, "Bottles", step.label, () => client.patchBottle(step.id!, step.patchBody!));
      if (done) summary.counts.Bottles.updated += 1;
    } else if (!ingredientIds.has(step.ingredientKey)) {
      summary.counts.Bottles.skipped += 1;
      summary.warnings.push(`bottle "${step.label}" skipped: its ingredient was not created`);
    } else {
      const id = await attempt(summary, "Bottles", step.label, () => post(step));
      if (id) {
        summary.counts.Bottles.created += 1;
        created.push({ step, id, label: step.label });
      }
    }
  }
  await confirmCreated<Step>(
    run,
    "Bottles",
    created,
    (listing, step, id) =>
      listing.some(
        (item) =>
          item.id === ingredientIds.get(step.ingredientKey) &&
          item.bottles.some((bottle) => bottle.id === id && bottleKey(step.ingredientKey, bottle.brandName) === step.key),
      ),
    (step) => post(step, freshKey("bottle")),
    (step, id) => {
      if (id) bottleIds.set(step.key, id);
    },
  );
}

/** False when the POST was a stale replay: nothing exists under that id and name. */
async function cocktailExists(run: Run, id: string, key: string): Promise<boolean> {
  try {
    const detail = await run.client.getCocktailDetail(id);
    return normalizeCatalogKey(detail.name) === key;
  } catch (error) {
    if (!(error instanceof ImportApiError) || isOutage(error) || error instanceof ImportAuthError) throw error;
    if (error.status === 404) return false;
    run.summary.warnings.push(`a new cocktail could not be verified: ${describeError(error)}`);
    return true;
  }
}

async function syncCocktails(run: Run): Promise<void> {
  const { client, plan, summary, ingredientIds, bottleIds, cocktailIds } = run;
  for (const step of plan.cocktails) {
    if (step.id) cocktailIds.set(step.key, step.id);
    if (step.action === "skip") {
      summary.counts.Cocktails.skipped += 1;
      continue;
    }
    const body = buildCocktailBody(
      step.manifest,
      (key) => ingredientIds.get(key) ?? null,
      (key) => bottleIds.get(key) ?? null,
    );
    if (!body) {
      summary.counts.Cocktails.skipped += 1;
      summary.warnings.push(`cocktail "${step.name}" skipped: an ingredient or pinned bottle was not created`);
      continue;
    }
    if (step.action === "update") {
      const done = await attempt(summary, "Cocktails", step.name, () => client.replaceCocktail(step.id!, body));
      if (done) summary.counts.Cocktails.updated += 1;
      continue;
    }
    const id = await attempt(summary, "Cocktails", step.name, async () => {
      const first = await client.createCocktail(body);
      summary.counts.Cocktails.created += 1;
      if (await cocktailExists(run, first.id, step.key)) return first.id;
      summary.counts.Cocktails.created -= 1;
      const second = await client.createCocktail(body, freshKey("cocktail"));
      summary.counts.Cocktails.created += 1;
      return second.id;
    });
    if (id) cocktailIds.set(step.key, id);
  }
}

async function remember(run: Run, gallery: GalleryStep, photo: PlannedPhoto, photoId: string): Promise<void> {
  run.state = withTrackedPhoto(run.state, run.origin, gallery.cocktailKey, photo.file.sha256, {
    photoId,
    updatedAt: new Date().toISOString(),
  });
  await saveImportState(run.statePath, run.state);
}

/** Uploads one photo and returns the gallery as the server then has it. */
async function uploadPhoto(
  run: Run,
  gallery: GalleryStep,
  photo: PlannedPhoto,
  cocktailId: string,
  isNewCocktail: boolean,
): Promise<ApiCocktailPhoto[] | null> {
  const bytes = await readVerifiedPhoto(photo.file);
  const upload = {
    fileBytes: bytes,
    filename: `photo.${photo.file.mimeType.split("/")[1]}`,
    mimeType: photo.file.mimeType,
    altText: uploadAltText(photo.altText),
    // --create-only reconciles nothing afterwards, and must not move an existing cocktail's Hero.
    ...(photo.explicitHero && (!run.plan.createOnly || isNewCocktail) ? { isHero: true } : {}),
  };
  for (const key of [undefined, freshKey("photo")]) {
    const { id } = await run.client.uploadCocktailPhoto(cocktailId, upload, key);
    let detail: ApiCocktailDetail;
    try {
      detail = await run.client.getCocktailDetail(cocktailId);
    } catch (error) {
      // The planner ignores ids the gallery does not hold, so recording an unverified one is safe.
      await remember(run, gallery, photo, id);
      photo.photoId = id;
      // The run stops here, so the upload is counted now.
      if (isOutage(error) || error instanceof ImportAuthError) run.summary.counts.Photos.created += 1;
      throw error;
    }
    if (detail.photos.some((stored) => stored.id === id)) {
      await remember(run, gallery, photo, id);
      photo.photoId = id;
      return detail.photos;
    }
  }
  throw new ItemError("the server reported an upload that is not in the gallery");
}

async function syncGallery(run: Run, gallery: GalleryStep): Promise<void> {
  const { client, plan, summary } = run;
  const counts = summary.counts.Photos;
  const cocktailId = run.cocktailIds.get(gallery.cocktailKey);
  if (!cocktailId) {
    counts.skipped += gallery.photos.length;
    summary.warnings.push(`photos of "${gallery.name}" skipped: the cocktail was not created`);
    return;
  }
  const isNewCocktail = plan.cocktails.some((step) => step.key === gallery.cocktailKey && step.action === "create");
  let remote = gallery.remote;
  const uploaded = new Set<PlannedPhoto>();
  const failed = new Set<PlannedPhoto>();

  for (const photo of gallery.photos) {
    if (photo.matchedBy === "altText" && gallery.backfill) await remember(run, gallery, photo, photo.photoId!);
    if (photo.action !== "upload") continue;
    const stored = await attempt(summary, "Photos", photo.label, () =>
      uploadPhoto(run, gallery, photo, cocktailId, isNewCocktail),
    );
    if (stored) {
      remote = stored;
      uploaded.add(photo);
      counts.created += 1;
    } else failed.add(photo);
  }

  const updated = new Set<string>();
  const broken = new Set<string>();
  if (!plan.createOnly) {
    try {
      const changes = reconcileGallery(gallery.photos, remote);
      const labelOf = (id: string) => gallery.photos.find((photo) => photo.photoId === id)?.label ?? gallery.name;
      const patch = async (photoId: string, body: { isHero?: true; altText?: string | null }) => {
        const done = await attempt(summary, "Photos", labelOf(photoId), () =>
          client.patchCocktailPhoto(cocktailId, photoId, body),
        );
        (done ? updated : broken).add(photoId);
      };
      for (const { photoId, altText } of changes.altText) await patch(photoId, { altText });
      if (changes.heroId) await patch(changes.heroId, { isHero: true });
      if (changes.order) {
        const done = await attempt(summary, "Photos", `${gallery.name} gallery order`, () =>
          client.reorderCocktailPhotos(cocktailId, changes.order!),
        );
        if (done) for (const id of changes.moved) updated.add(id);
      }
    } catch (error) {
      // The run stops here, so the updates already made are counted now.
      for (const photo of gallery.photos) {
        const id = photo.photoId;
        if (id && updated.has(id) && !broken.has(id) && !uploaded.has(photo)) counts.updated += 1;
      }
      throw error;
    }
  }

  // Each photo is counted once; its failures were counted as they happened.
  for (const photo of gallery.photos) {
    if (uploaded.has(photo) || failed.has(photo) || (photo.photoId && broken.has(photo.photoId))) continue;
    counts[photo.photoId && updated.has(photo.photoId) ? "updated" : "skipped"] += 1;
  }
}

function formatSummary({ counts, warnings }: ImportSummary): string[] {
  return [
    ...Object.entries(counts).map(
      ([category, c]) =>
        `${category}: ${c.created} created, ${c.updated} updated, ${c.skipped} skipped, ${c.failed} failed`,
    ),
    ...warnings.map((warning) => `Warning: ${warning}`),
  ];
}

/** Returns the process exit code: 0 success, 1 any failure. */
export async function runImport(options: ImportRunOptions, deps: ImportRunDeps = {}): Promise<number> {
  const {
    env = process.env,
    stdout = (line: string) => console.log(line),
    stderr = (line: string) => console.error(line),
    createClient = (config: ImportClientConfig) => new ImportApiClient(config),
  } = deps;
  let secrets: ImportSecrets = {};
  // Names come from the manifest, so control characters are dropped along with secrets.
  const clean = (line: string) => redactImportSecrets(line, secrets).replace(/\p{Cc}/gu, " ");
  const out = (line: string) => stdout(clean(line));
  const err = (line: string) => stderr(clean(line));
  const summary = emptySummary();
  let syncing = false;
  const report = () => {
    for (const line of formatSummary(summary)) out(line);
    for (const failure of summary.failures) err(`Failed: ${failure}`);
  };

  try {
    // Before the environment or the network: a broken manifest fails offline.
    const checked = await preflightCatalogManifest({
      manifestPath: options.manifestPath,
      photosBaseDir: options.photosBaseDir,
    });
    if (!checked.ok) {
      for (const issue of checked.issues) err(`${issue.path || "manifest"}: ${issue.message}`);
      return 1;
    }

    const config = loadImportClientConfig(env);
    secrets = config;
    const client = createClient(config);
    const state = await loadImportState(options.statePath);

    const ingredients = await client.listAllIngredients();
    const wanted = new Set(checked.manifest.cocktails.map((cocktail) => normalizeCatalogKey(cocktail.name)));
    const cocktails = new Map<string, ApiCocktailDetail>();
    for (const card of await client.listAllCocktails()) {
      const key = normalizeCatalogKey(card.name);
      if (wanted.has(key)) cocktails.set(key, await client.getCocktailDetail(card.id));
    }

    const plan = buildImportPlan({
      manifest: checked.manifest,
      photos: checked.photos,
      ingredients,
      cocktails,
      tracked: trackedPhotosFor(state, config.origin),
      createOnly: options.createOnly,
    });
    if (options.dryRun) {
      for (const line of formatPlanReport(plan)) out(line);
      return 0;
    }

    summary.warnings.push(...plan.warnings);
    const run: Run = {
      client,
      plan,
      summary,
      origin: config.origin,
      statePath: options.statePath,
      state,
      ingredientIds: new Map(),
      bottleIds: new Map(),
      cocktailIds: new Map(),
    };
    // An unwritable state path must fail before a photo reaches the server.
    if (plan.galleries.some((gallery) => gallery.photos.some((p) => p.action === "upload" || p.matchedBy === "altText"))) {
      await saveImportState(options.statePath, state);
    }
    syncing = true;
    await syncIngredients(run);
    await syncBottles(run);
    await syncCocktails(run);
    for (const gallery of plan.galleries) await syncGallery(run, gallery);
    report();
    return summary.failures.length > 0 ? 1 : 0;
  } catch (error) {
    if (syncing) report();
    const safe =
      error instanceof ImportApiError || error instanceof ImportConfigError || error instanceof ImportStateError;
    // Any other message could quote a path or a response.
    const reason = safe ? error.message : error instanceof Error ? error.name : "unknown error";
    err(`Import stopped: ${reason}`);
    return 1;
  }
}
