"use client";

// A one-line summary of a Cocktail's photos over the gallery, which opens in place under it.
import { useCallback, useId, useRef, useState } from "react";

import { Button, surfaceCardClass } from "@/components/ui";
import type { CocktailDetail } from "@/modules/catalog/read-service";

import { CocktailGalleryManager } from "./CocktailGalleryManager";
import type { Call } from "./shared";

type Photo = CocktailDetail["photos"][number];

const bar = surfaceCardClass.replace(" p-4", " p-3");

export function RecipePhotos({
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
  const [open, setOpen] = useState(false);
  const [uploading, setUploading] = useState(false);
  const panel = useId();
  // Counts re-reads: several uploads can have some in flight at once, and only the latest may apply.
  const reads = useRef(0);

  // The gallery owns the photos; the bar follows what the server tells it.
  const galleryCall: Call = useCallback(
    async <T,>(path: string, method?: string, body?: unknown, signal?: AbortSignal) => {
      const detail = `/api/v1/cocktails/${cocktailId}`;
      // The gallery's own re-read is numbered when it starts, like ours.
      const own = path === detail ? ++reads.current : 0;
      const result = await call<T>(path, method, body, signal);
      if (!result.ok) return result;
      if (own) {
        if (own === reads.current) setPhotos((result.data as CocktailDetail).photos);
      } else if (method && method !== "GET") {
        const mine = ++reads.current;
        void call<CocktailDetail>(detail).then((read) => {
          if (read.ok && mine === reads.current) setPhotos(read.data.photos);
        });
      }
      return result;
    },
    [call, cocktailId],
  );

  if (!cocktailId) {
    return (
      <section aria-label="Photos" className={bar}>
        <p className="text-sm text-ink-muted">Save drink first to add photos</p>
      </section>
    );
  }
  const cover = photos.find((photo) => photo.isHero) ?? photos[0];
  return (
    <div className="space-y-2">
      <div className={`flex items-center gap-3 ${bar}`}>
        {cover ? (
          // eslint-disable-next-line @next/next/no-img-element -- gated media, already sized and encoded
          <img src={cover.variants.thumb.url} alt="" className="h-12 w-12 shrink-0 rounded-lg object-cover" />
        ) : (
          <span aria-hidden="true" className="h-12 w-12 shrink-0 rounded-lg bg-surface-raised" />
        )}
        <p className="min-w-0 flex-1 text-sm tabular-nums">
          {photos.length} {photos.length === 1 ? "photo" : "photos"}
          {uploading && <span className="block text-ink-muted">Uploading…</span>}
        </p>
        <Button aria-expanded={open} aria-controls={panel} onClick={() => setOpen(!open)}>
          {open ? "Hide photos" : "Manage photos"}
        </Button>
      </div>
      {/* Hidden rather than unmounted, so closing it never cancels an upload. */}
      <div id={panel} hidden={!open}>
        <CocktailGalleryManager
          cocktailId={cocktailId}
          initialPhotos={initialPhotos}
          call={galleryCall}
          onUploading={(on) => {
            setUploading(on);
            // An upload's error and its Retry are in the panel, so a finished upload opens it.
            if (!on) setOpen(true);
            onUploading(on);
          }}
        />
      </div>
    </div>
  );
}
