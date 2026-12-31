"use client";

// The Co-Host cocktail list, and the editor, gallery and delete dialog it opens.
import { useCallback, useEffect, useRef, useState } from "react";

import { Pager, useHydrated } from "@/components/access/ui";
import {
  Badge,
  Button,
  ConfirmDialog,
  errorTextClass,
  inputFieldClass,
  surfaceCardClass,
  textClass,
} from "@/components/ui";
import type { CatalogFeatureSettings } from "@/modules/catalog/feature-service";
import type { CocktailCard, CocktailDetail } from "@/modules/catalog/read-service";

import { describe } from "./api";
import { CatalogFeatureControl, useCatalogFeature } from "./CatalogFeatureControl";
import { CocktailEditorForm } from "./CocktailEditorForm";
import { DeleteCocktailDialog } from "./DeleteCocktailDialog";
import { clearDraft, DRAFT_PREFIX, draftKeys, listDraftKeys } from "./draft-storage";
import { RecipePhotos } from "./RecipePhotos";
import { Guarded, useCatalogApi, useCatalogList } from "./shared";

const card = `space-y-3 ${surfaceCardClass}`;

interface InitialPage {
  items: CocktailCard[];
  pagination: { limit: number; offset: number; total: number; hasMore: boolean };
}

type Editing = { detail: CocktailDetail | null; revision: number; saved: boolean; session: number };

export function CocktailManager({
  initial,
  initialFeature,
}: {
  initial: InitialPage;
  /** Absent when the server could not read it; the browser then asks. */
  initialFeature?: CatalogFeatureSettings;
}) {
  const hydrated = useHydrated();
  const { call, expired, forbidden } = useCatalogApi();
  const list = useCatalogList<CocktailCard>("/api/v1/cocktails", { makeableOnly: "false" }, initial, call);
  const feature = useCatalogFeature(initialFeature, call);
  const [editing, setEditing] = useState<Editing | null>(null);
  const [deleting, setDeleting] = useState<{ id: string; name: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [uploading, setUploading] = useState(false);
  const [leaving, setLeaving] = useState(false);

  // Bumped by every move between the list and an editor, so a late response cannot undo a later move.
  const session = useRef(0);
  const listRef = useRef<HTMLUListElement>(null);
  // Set on delete: the triggering card leaves only when the list has reloaded.
  const afterDelete = useRef<HTMLElement | null>(null);

  const open = useCallback(
    async (id: string) => {
      setError(null);
      const mine = ++session.current;
      const result = await call<CocktailDetail>(`/api/v1/cocktails/${id}`);
      if (mine !== session.current) return;
      if (result.ok) return setEditing({ detail: result.data, revision: 0, saved: false, session: mine });
      if (result.status === 404) clearDraft(draftKeys.cocktail(id));
      setError(describe(result));
    },
    [call],
  );

  // Back from signing in again (or a reload): reopen whatever was being edited.
  useEffect(() => {
    const keys = listDraftKeys();
    if (keys.includes(draftKeys.newCocktail)) {
      setEditing({ detail: null, revision: 0, saved: false, session: session.current });
      return;
    }
    const prefix = `${DRAFT_PREFIX}cocktail:`;
    const key = keys.find((candidate) => candidate.startsWith(prefix));
    if (key) void open(key.slice(prefix.length));
  }, [open]);

  const close = () => {
    session.current++;
    setLeaving(false);
    setUploading(false);
    setEditing(null);
    list.reload();
    // Editing or deleting the featured cocktail changes what the bar says.
    feature.refresh();
  };

  return (
    <Guarded expired={expired} forbidden={forbidden}>
      {error && (
        <p role="alert" className={errorTextClass}>
          {error}
        </p>
      )}
      {editing ? (
        <div className="flex flex-col gap-4">
          <Button className="self-start" onClick={() => (uploading ? setLeaving(true) : close())}>
            Back to list
          </Button>
          <h2 className={`break-words ${textClass.heading}`}>
            {editing.detail ? `Edit ${editing.detail.name}` : "New cocktail"}
          </h2>
          {/* Outside the keyed editor: a save remounts that, which must not cancel an upload. */}
          <RecipePhotos
            key={editing.detail?.id ?? "new"}
            cocktailId={editing.detail?.id ?? null}
            initialPhotos={editing.detail?.photos ?? []}
            call={call}
            onUploading={(on) => {
              setUploading(on);
              if (!on) setLeaving(false);
            }}
          />
          <CocktailEditorForm
            key={`${editing.session}:${editing.revision}`}
            detail={editing.detail}
            saved={editing.saved}
            call={call}
            onSaved={(detail, keepForm) => {
              // The editor that sent the save may have been left while it was in flight.
              if (editing.session !== session.current) {
                feature.refresh();
                return list.reload();
              }
              const revision = keepForm ? editing.revision : editing.revision + 1;
              setEditing({ detail, revision, saved: true, session: editing.session });
            }}
          />
          {leaving && uploading && (
            <ConfirmDialog
              fallbackFocusRef={listRef}
              title="A photo is still uploading"
              confirmLabel="Leave and cancel upload"
              busy={false}
              onConfirm={close}
              onCancel={() => setLeaving(false)}
            >
              <p>Leaving cancels the upload. A photo that was already sent may still be saved.</p>
            </ConfirmDialog>
          )}
          {editing.detail && (
            <Button
              variant="danger"
              className="self-start"
              onClick={() => {
                afterDelete.current = null;
                setDeleting({ id: editing.detail!.id, name: editing.detail!.name });
              }}
            >
              Delete cocktail
            </Button>
          )}
        </div>
      ) : (
        <>
          <CatalogFeatureControl state={feature} call={call} />
          <Button
            variant="primary"
            disabled={!hydrated}
            onClick={() => setEditing({ detail: null, revision: 0, saved: false, session: ++session.current })}
          >
            New cocktail
          </Button>
          <input
            type="search"
            aria-label="Search cocktails"
            placeholder="Search cocktails"
            maxLength={100}
            className={inputFieldClass}
            disabled={!hydrated}
            value={list.text}
            onChange={(event) => list.setText(event.target.value)}
          />
          {list.error && (
            <p role="alert" className={errorTextClass}>
              {list.error}
            </p>
          )}
          {list.page.items.length === 0 && <p className="text-ink-muted">No cocktails found.</p>}
          <ul ref={listRef} tabIndex={-1} aria-label="Cocktails" className="grid grid-cols-1 gap-3 md:grid-cols-2">
            {list.page.items.map((cocktail) => (
              <li key={cocktail.id} className={card}>
                <h2 className="break-words font-semibold">{cocktail.name}</h2>
                <div className="flex flex-wrap items-center gap-2">
                  <Badge tone={cocktail.isMakeable ? "ready" : "warn"}>
                    {cocktail.isMakeable ? "Makeable" : "Unavailable"}
                  </Badge>
                  <span className="text-sm text-ink-muted">
                    {cocktail.photoCount} {cocktail.photoCount === 1 ? "photo" : "photos"}
                  </span>
                </div>
                <div className="flex flex-wrap gap-2">
                  <Button disabled={!hydrated} onClick={() => open(cocktail.id)}>
                    Edit
                  </Button>
                  <Button
                    variant="danger"
                    disabled={!hydrated}
                    onClick={() => {
                      afterDelete.current = null;
                      setDeleting(cocktail);
                    }}
                  >
                    Delete
                  </Button>
                </div>
              </li>
            ))}
          </ul>
          <Pager page={list.page} move={list.move} />
        </>
      )}
      {deleting && (
        <DeleteCocktailDialog
          cocktail={deleting}
          call={call}
          onClose={() => setDeleting(null)}
          returnFocusRef={afterDelete}
          fallbackFocusRef={listRef}
          onDeleted={() => {
            afterDelete.current = listRef.current;
            clearDraft(draftKeys.cocktail(deleting.id));
            setDeleting(null);
            close();
          }}
        />
      )}
    </Guarded>
  );
}
