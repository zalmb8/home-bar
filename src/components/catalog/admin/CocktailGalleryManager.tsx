"use client";

import { useEffect, useLayoutEffect, useRef, useState } from "react";

import {
  buttonDanger,
  buttonSecondary,
  cardClass,
  ConfirmModal,
  errorClass,
  inputClass,
} from "@/components/access/ui";
import type { CocktailDetail } from "@/modules/catalog/read-service";

import { describe, type Failure } from "./api";
import { Badge, isSignedOut, type Call } from "./shared";

type Photo = CocktailDetail["photos"][number];

const MAX_PHOTOS = 20;
const MAX_FILE_BYTES = 10_485_760;

interface Problem {
  id: number;
  message: string;
  /** Present when the same file can be sent again, by hand. */
  retry?: File;
}

let nextProblem = 0;

const BUSY_REASONS = ["image_pipeline_busy", "photo_upload_busy"];

/** A lost session or role, which a second request could not get past either. */
const refused = (failure: Failure) => isSignedOut(failure) || failure.code === "FORBIDDEN_COHOST_REQUIRED";

const uploadMessage = (file: File, failure: Failure) => {
  if (failure.status === 503) {
    return BUSY_REASONS.includes(failure.details.reason ?? "")
      ? `${file.name}: Image processor busy — retry in 5s`
      : `${file.name}: Service temporarily busy — please retry`;
  }
  if (failure.status === 413) return `${file.name} exceeds the 10 MB limit`;
  return `${file.name}: ${describe(failure)}`;
};

export function CocktailGalleryManager({
  cocktailId,
  initialPhotos,
  call,
  onUploading,
}: {
  cocktailId: string | null;
  initialPhotos: Photo[];
  call: Call;
  onUploading: (uploading: boolean) => void;
}) {
  const [photos, setPhotos] = useState(initialPhotos);
  const [problems, setProblems] = useState<Problem[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [uploading, setUploading] = useState(false);
  const [cancelled, setCancelled] = useState(false);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const inFlight = useRef<AbortController | null>(null);
  useEffect(
    () => () => {
      inFlight.current?.abort();
      inFlight.current = null;
    },
    [],
  );
  // By photo id. Bumped when a re-read brings different alt text, which remounts that input with it;
  // the others keep what is typed in them.
  const [reread, setReread] = useState<Record<string, number>>({});
  const shown = useRef(photos);
  useLayoutEffect(() => {
    shown.current = photos;
  });

  if (!cocktailId) {
    return (
      <section aria-label="Photos" className={cardClass}>
        <h2 className="text-lg font-semibold">Photos</h2>
        <p className="text-neutral-400">Save cocktail first to add photos</p>
      </section>
    );
  }
  const base = `/api/v1/cocktails/${cocktailId}/photos`;
  const full = photos.length >= MAX_PHOTOS;
  // Looked up on every render, so a photo that leaves the list takes its dialog with it.
  const deletingIndex = photos.findIndex((photo) => photo.id === deletingId);
  const deleting = photos[deletingIndex];

  /** Shows what the server holds now: another tab, or a cancelled upload, may have changed it. */
  async function reconcile() {
    const result = await call<CocktailDetail>(`/api/v1/cocktails/${cocktailId}`);
    if (!result.ok) return;
    const changed = result.data.photos.filter((photo) =>
      shown.current.some((other) => other.id === photo.id && other.altText !== photo.altText),
    );
    setPhotos(result.data.photos);
    setReread((counts) => ({
      ...counts,
      ...Object.fromEntries(changed.map(({ id }) => [id, (counts[id] ?? 0) + 1])),
    }));
  }

  async function upload(files: File[]) {
    const controller = new AbortController();
    inFlight.current = controller;
    setBusy(true);
    setUploading(true);
    onUploading(true);
    setCancelled(false);
    let failed = false;
    for (const file of files) {
      if (file.size > MAX_FILE_BYTES) {
        setProblems((list) => [...list, { id: nextProblem++, message: `${file.name} exceeds the 10 MB limit` }]);
        continue;
      }
      const form = new FormData();
      form.set("file", file);
      const result = await call<Photo>(base, "POST", form, controller.signal);
      if (controller.signal.aborted) break;
      if (result.ok) {
        setPhotos((list) => [...list, result.data].sort((a, b) => a.displayOrder - b.displayOrder));
      } else {
        // Only refusals: after a lost response the photo may be stored, and sending it again would duplicate it.
        const retry = result.status === 429 || result.status === 503 ? file : undefined;
        setProblems((list) => [...list, { id: nextProblem++, message: uploadMessage(file, result), retry }]);
        // The remaining files would be refused too, after being sent in full.
        if (refused(result)) break;
        failed = true;
      }
    }
    // The gallery was left: the upload guard may now belong to another editor.
    if (inFlight.current !== controller) return;
    inFlight.current = null;
    setUploading(false);
    onUploading(false);
    if (controller.signal.aborted || failed) await reconcile();
    setBusy(false);
  }

  async function change(work: () => Promise<Failure | null>) {
    setBusy(true);
    setError(null);
    const failure = await work();
    if (failure) {
      setError(describe(failure));
      if (!refused(failure)) await reconcile();
    }
    setBusy(false);
  }

  const move = (index: number, direction: 1 | -1) =>
    change(async () => {
      const ids = photos.map((photo) => photo.id);
      [ids[index], ids[index + direction]] = [ids[index + direction]!, ids[index]!];
      const result = await call<{ photos: Photo[] }>(`${base}/order`, "PUT", { photoIds: ids });
      if (!result.ok) return result;
      setPhotos(result.data.photos);
      return null;
    });

  const setHero = (id: string) =>
    change(async () => {
      const result = await call(`${base}/${id}`, "PATCH", { isHero: true });
      if (!result.ok) return result;
      setPhotos((list) => list.map((photo) => ({ ...photo, isHero: photo.id === id })));
      return null;
    });

  const saveAltText = (id: string, altText: string) =>
    change(async () => {
      const result = await call<Photo>(`${base}/${id}`, "PATCH", { altText: altText.trim() || null });
      if (!result.ok) return result;
      setPhotos((list) => list.map((photo) => (photo.id === id ? { ...photo, altText: result.data.altText } : photo)));
      return null;
    });

  const remove = (id: string) =>
    change(async () => {
      const result = await call<{ promotedHeroPhotoId: string | null }>(`${base}/${id}`, "DELETE");
      if (!result.ok) return result;
      const promoted = result.data.promotedHeroPhotoId;
      setPhotos((list) =>
        list
          .filter((photo) => photo.id !== id)
          .map((photo) => (photo.id === promoted ? { ...photo, isHero: true } : photo)),
      );
      return null;
    });

  return (
    <section aria-label="Photos" className={cardClass}>
      <h2 className="text-lg font-semibold">Photos</h2>
      <p className="text-sm text-neutral-400">
        {photos.length} / {MAX_PHOTOS} · up to 10 MB each
      </p>
      <label className="block space-y-1 text-sm">
        <span className="block text-neutral-300">{busy ? "Working…" : "Add photos"}</span>
        <input
          type="file"
          multiple
          accept="image/jpeg,image/png,image/webp,image/heic,image/heif"
          className={`${inputClass} text-sm`}
          disabled={busy || full}
          onChange={(event) => {
            const files = [...(event.target.files ?? [])];
            // So that choosing the same file again fires another change.
            event.target.value = "";
            setProblems([]);
            void upload(files);
          }}
        />
      </label>
      {uploading && (
        <button
          type="button"
          className={buttonSecondary}
          onClick={() => {
            inFlight.current?.abort();
            setCancelled(true);
          }}
        >
          Cancel upload
        </button>
      )}
      {cancelled && (
        <p role="status" className="text-sm text-amber-300">
          Upload cancelled. A photo that was already sent may still be saved.
        </p>
      )}
      {problems.length > 0 && (
        <ul className="space-y-2">
          {problems.map((problem) => (
            <li key={problem.id} role="alert" className="space-y-2 rounded-lg border border-red-500 p-2">
              <p className={`${errorClass} break-words`}>{problem.message}</p>
              {problem.retry && (
                <button
                  type="button"
                  className={buttonSecondary}
                  disabled={busy || full}
                  onClick={() => {
                    setProblems((list) => list.filter((other) => other.id !== problem.id));
                    void upload([problem.retry!]);
                  }}
                >
                  Retry
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
      {error && (
        <p role="alert" className={errorClass}>
          {error}
        </p>
      )}
      <ul aria-label="Gallery" className="grid grid-cols-1 gap-3 md:grid-cols-3">
        {photos.map((photo, index) => (
          <li key={photo.id} className="min-w-0 space-y-2 rounded-lg border border-neutral-700 p-2">
            {/* eslint-disable-next-line @next/next/no-img-element -- gated media, already sized and encoded */}
            <img
              src={photo.variants.thumb.url}
              width={photo.variants.thumb.width}
              height={photo.variants.thumb.height}
              alt={photo.altText ?? `Photo ${index + 1}`}
              className="aspect-[3/4] w-full rounded-md object-cover"
            />
            {photo.isHero ? (
              <Badge on>Hero Photo</Badge>
            ) : (
              <button type="button" className={`${buttonSecondary} w-full`} disabled={busy} onClick={() => setHero(photo.id)}>
                Set as Hero
              </button>
            )}
            <form
              className="flex gap-2"
              onSubmit={(event) => {
                event.preventDefault();
                void saveAltText(photo.id, String(new FormData(event.currentTarget).get("altText")));
              }}
            >
              <input
                key={reread[photo.id] ?? 0}
                name="altText"
                aria-label={`Alt text for photo ${index + 1}`}
                placeholder="Alt text"
                maxLength={200}
                defaultValue={photo.altText ?? ""}
                className={inputClass}
              />
              <button type="submit" className={buttonSecondary} disabled={busy}>
                Save
              </button>
            </form>
            <div className="grid grid-cols-2 gap-2">
              <button type="button" className={buttonSecondary} disabled={busy || index === 0} onClick={() => move(index, -1)}>
                Move Earlier
              </button>
              <button
                type="button"
                className={buttonSecondary}
                disabled={busy || index === photos.length - 1}
                onClick={() => move(index, 1)}
              >
                Move Later
              </button>
            </div>
            <button type="button" className={`${buttonDanger} w-full`} disabled={busy} onClick={() => setDeletingId(photo.id)}>
              Delete photo
            </button>
          </li>
        ))}
      </ul>
      {deleting && (
        <ConfirmModal
          title={deleting.altText ? `Delete "${deleting.altText}"?` : `Delete Photo ${deletingIndex + 1}?`}
          confirmLabel="Delete permanently"
          busy={busy}
          onConfirm={async () => {
            await remove(deleting.id);
            setDeletingId(null);
          }}
          onCancel={() => setDeletingId(null)}
        >
          <p>This permanently deletes the photo.</p>
          {deleting.isHero && (
            <p>
              {photos.length > 1
                ? "It is the Hero Photo, so another photo takes its place."
                : "It is the Hero Photo, and the cocktail is left without one."}
            </p>
          )}
        </ConfirmModal>
      )}
    </section>
  );
}
