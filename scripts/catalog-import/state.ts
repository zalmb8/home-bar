// Local, gitignored record of which server photo each source photo became (#350). The origin is kept
// only as a hash and the API Token never. Error messages carry no path and no file content.
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";

export const DEFAULT_STATE_FILENAME = ".import-state.json";

export class ImportStateError extends Error {
  override name = "ImportStateError";
}

const trackedPhoto = z.strictObject({ photoId: z.string().min(1), updatedAt: z.string() });
const cocktailPhotos = z.record(z.string(), trackedPhoto);
const originState = z.strictObject({ photos: z.record(z.string(), cocktailPhotos) });
const stateSchema = z.strictObject({ version: z.literal(1), origins: z.record(z.string(), originState) });

export type TrackedPhoto = z.infer<typeof trackedPhoto>;
export type ImportState = z.infer<typeof stateSchema>;
/** Normalized cocktail name → source photo SHA-256 → server photo. */
export type TrackedCocktailPhotos = Record<string, Record<string, TrackedPhoto>>;

export const originKey = (origin: string): string => createHash("sha256").update(origin).digest("hex");

export const emptyImportState = (): ImportState => ({ version: 1, origins: {} });

/** Keys come from user text, so inherited properties such as `constructor` must not count. */
export const own = <T>(record: Record<string, T>, key: string): T | undefined =>
  Object.hasOwn(record, key) ? record[key] : undefined;

export const trackedPhotosFor = (state: ImportState, origin: string): TrackedCocktailPhotos =>
  own(state.origins, originKey(origin))?.photos ?? {};

/** Returns a new state; `entry` null forgets the photo. */
export function withTrackedPhoto(
  state: ImportState,
  origin: string,
  cocktailKey: string,
  sha256: string,
  entry: TrackedPhoto | null,
): ImportState {
  const photos = trackedPhotosFor(state, origin);
  const cocktail = { ...own(photos, cocktailKey) };
  if (entry) cocktail[sha256] = entry;
  else delete cocktail[sha256];
  return {
    version: 1,
    origins: { ...state.origins, [originKey(origin)]: { photos: { ...photos, [cocktailKey]: cocktail } } },
  };
}

/** A missing file is an empty state. */
export async function loadImportState(statePath: string): Promise<ImportState> {
  let source: string;
  try {
    source = await readFile(statePath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return emptyImportState();
    throw new ImportStateError("The import state file could not be read.");
  }
  let json: unknown;
  try {
    json = JSON.parse(source);
  } catch {
    // The parser's message quotes the file, so it is dropped.
    throw new ImportStateError("The import state file is not valid JSON. Repair or remove it.");
  }
  const parsed = stateSchema.safeParse(json);
  if (!parsed.success) {
    throw new ImportStateError("The import state file does not match the expected format. Repair or remove it.");
  }
  return parsed.data;
}

/** Atomic: a sibling temporary file is renamed over the target. */
export async function saveImportState(statePath: string, state: ImportState): Promise<void> {
  const temporary = `${statePath}.${randomUUID()}.tmp`;
  try {
    await mkdir(path.dirname(statePath), { recursive: true });
    await writeFile(temporary, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600, flag: "wx" });
    await rename(temporary, statePath);
  } catch {
    await rm(temporary, { force: true }).catch(() => undefined);
    throw new ImportStateError("The import state file could not be written.");
  }
}
