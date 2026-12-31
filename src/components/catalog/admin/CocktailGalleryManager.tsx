"use client";

import { useEffect, useLayoutEffect, useRef, useState } from "react";

import {
  Badge,
  Button,
  ChevronLeftIcon,
  ChevronRightIcon,
  ConfirmDialog,
  describeActionError,
  errorTextClass,
  inputFieldClass,
  surfaceCardClass,
  TrashIcon,
  useToast,
} from "@/components/ui";
import type { CocktailDetail } from "@/modules/catalog/read-service";

import { describe, type Failure } from "./api";
import { isSignedOut, type Call } from "./shared";

const card = `space-y-3 ${surfaceCardClass}`;

type Photo = CocktailDetail["photos"][number];

const MAX_PHOTOS = 20;
const MAX_FILE_BYTES = 10_485_760;

/** One picked file. Its key makes the server store it once, however often it is sent. */
interface Upload {
  file: File;
  key: string;
  /** Some send of this file may have stored it. A later refusal does not undo that. */
  maybeStored?: boolean;
}

interface Problem {
  id: number;
  message: string;
  /** Present when the same file can be sent again, by hand. */
  retry?: Upload;
}

/** Not `crypto.randomUUID`, which browsers offer only over HTTPS or on localhost. */
const newKey = () =>
  Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, "0")).join("");

let nextProblem = 0;

const BUSY_REASONS = ["image_pipeline_busy", "photo_upload_busy"];
/** 400s for a body that did not arrive whole, which the same file may manage next time. */
const INTERRUPTED_REASONS = ["upload_timeout", "upload_aborted"];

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
  cocktailId: string;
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
  const toast = useToast();
  // Where focus goes once a deleted photo's tile is gone.
  const heading = useRef<HTMLHeadingElement>(null);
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

  async function upload(uploads: Upload[], retrying = false) {
    const controller = new AbortController();
    inFlight.current = controller;
    setBusy(true);
    setUploading(true);
    onUploading(true);
    setCancelled(false);
    let stale = false;
    for (const item of uploads) {
      const { file, key } = item;
      if (file.size > MAX_FILE_BYTES) {
        setProblems((list) => [...list, { id: nextProblem++, message: `${file.name} exceeds the 10 MB limit` }]);
        continue;
      }
      const form = new FormData();
      form.set("file", file);
      const result = await call<Photo>(base, "POST", form, controller.signal, { "Idempotency-Key": key });
      if (controller.signal.aborted) break;
      if (result.ok) {
        const photo = result.data;
        // A replay may answer with a photo a re-read already showed, or with one since changed or deleted.
        setPhotos((list) =>
          list.some((other) => other.id === photo.id)
            ? list
            : [...list, photo].sort((a, b) => a.displayOrder - b.displayOrder),
        );
        if (retrying) stale = true;
      } else {
        // No answer, an unreadable one, or a server error: the photo may be stored, and the key makes
        // sending it again safe. So would an interrupted body. Other 4xx refusals would only be repeated.
        const unanswered = result.status < 300 || result.status >= 500;
        item.maybeStored ||= unanswered;
        const interrupted = INTERRUPTED_REASONS.includes(result.details.reason ?? "");
        const retry = unanswered || interrupted || result.status === 429 ? item : undefined;
        setProblems((list) => [...list, { id: nextProblem++, message: uploadMessage(file, result), retry }]);
        // The remaining files would be refused too, after being sent in full.
        if (refused(result)) break;
        stale = true;
      }
    }
    // The gallery was left: the upload guard may now belong to another editor.
    if (inFlight.current !== controller) return;
    inFlight.current = null;
    setUploading(false);
    onUploading(false);
    if (controller.signal.aborted || stale) await reconcile();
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
    return failure;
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
    <section aria-label="Photos" className={card}>
      <h2 ref={heading} tabIndex={-1} className="text-lg font-semibold">
        Photos
      </h2>
      <p className="text-sm text-ink-muted">
        {photos.length} / {MAX_PHOTOS} · up to 10 MB each
      </p>
      <label className="block space-y-1 text-sm">
        <span className="block text-ink-muted">{busy ? "Working…" : "Add photos"}</span>
        <input
          type="file"
          multiple
          accept="image/jpeg,image/png,image/webp,image/heic,image/heif"
          className={`${inputFieldClass} text-sm`}
          disabled={busy || full}
          onChange={(event) => {
            const files = [...(event.target.files ?? [])];
            // So that choosing the same file again fires another change.
            event.target.value = "";
            setProblems([]);
            void upload(files.map((file) => ({ file, key: newKey() })));
          }}
        />
      </label>
      {uploading && (
        <Button
          onClick={() => {
            inFlight.current?.abort();
            setCancelled(true);
          }}
        >
          Cancel upload
        </Button>
      )}
      {cancelled && (
        <p role="status" className="text-sm text-accent-2">
          Upload cancelled. A photo that was already sent may still be saved.
        </p>
      )}
      {problems.length > 0 && (
        <ul className="space-y-2">
          {problems.map((problem) => (
            <li key={problem.id} role="alert" className="space-y-2 rounded-lg border border-danger-border p-2">
              <p className={`${errorTextClass} break-words`}>{problem.message}</p>
              {problem.retry && (
                <Button
                  disabled={busy || (full && !problem.retry.maybeStored)}
                  onClick={() => {
                    setProblems((list) => list.filter((other) => other.id !== problem.id));
                    void upload([problem.retry!], true);
                  }}
                >
                  Retry
                </Button>
              )}
            </li>
          ))}
        </ul>
      )}
      {error && (
        <p role="alert" className={errorTextClass}>
          {error}
        </p>
      )}
      <ul aria-label="Gallery" className="grid grid-cols-1 gap-3 md:grid-cols-3">
        {photos.map((photo, index) => (
          <li key={photo.id} className="min-w-0 space-y-2">
            {/* eslint-disable-next-line @next/next/no-img-element -- gated media, already sized and encoded */}
            <img
              src={photo.variants.thumb.url}
              width={photo.variants.thumb.width}
              height={photo.variants.thumb.height}
              alt={photo.altText ?? `Photo ${index + 1}`}
              className="aspect-[3/4] w-full rounded-md object-cover"
            />
            {photo.isHero ? (
              <Badge tone="ready">Cover</Badge>
            ) : (
              <Button className="w-full" disabled={busy} onClick={() => setHero(photo.id)}>
                Use as cover
              </Button>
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
                className={inputFieldClass}
              />
              <Button type="submit" disabled={busy}>
                Save
              </Button>
            </form>
            <div className="grid grid-cols-2 gap-2">
              <Button disabled={busy || index === 0} onClick={() => move(index, -1)}>
                <ChevronLeftIcon />
                Move earlier
              </Button>
              <Button
                disabled={busy || index === photos.length - 1}
                onClick={() => move(index, 1)}
              >
                Move later
                <ChevronRightIcon />
              </Button>
            </div>
            <Button variant="danger" className="w-full" disabled={busy} onClick={() => setDeletingId(photo.id)}>
              <TrashIcon />
              Delete photo
            </Button>
          </li>
        ))}
      </ul>
      {deleting && (
        <ConfirmDialog
          fallbackFocusRef={heading}
          title={deleting.altText ? `Delete "${deleting.altText}"?` : `Delete photo ${deletingIndex + 1}?`}
          confirmLabel="Delete permanently"
          busy={busy}
          onConfirm={async () => {
            toast.dismiss();
            const failure = await remove(deleting.id);
            setDeletingId(null);
            if (failure) toast.show({ message: describeActionError("delete the photo", describe(failure)), tone: "error" });
          }}
          onCancel={() => setDeletingId(null)}
        >
          <p>This permanently deletes the photo.</p>
          {deleting.isHero && (
            <p>
              {photos.length > 1
                ? "It is the cover photo, so another photo takes its place."
                : "It is the cover photo, and the cocktail is left without one."}
            </p>
          )}
        </ConfirmDialog>
      )}
    </section>
  );
}
