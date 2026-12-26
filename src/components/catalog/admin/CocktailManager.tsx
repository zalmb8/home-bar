"use client";

// The Co-Host cocktail list, and the editor, gallery and delete dialog it opens.
import { useCallback, useEffect, useRef, useState } from "react";

import { buttonDanger, buttonPrimary, buttonSecondary, cardClass, ConfirmModal, errorClass, inputClass, Pager, useHydrated } from "@/components/access/ui";
import type { CocktailCard, CocktailDetail } from "@/modules/catalog/read-service";

import { describe } from "./api";
import { CocktailEditorForm } from "./CocktailEditorForm";
import { CocktailGalleryManager } from "./CocktailGalleryManager";
import { DeleteCocktailDialog } from "./DeleteCocktailDialog";
import { clearDraft, DRAFT_PREFIX, draftKeys, listDraftKeys } from "./draft-storage";
import { Badge, Guarded, useCatalogApi, useCatalogList } from "./shared";

interface InitialPage {
  items: CocktailCard[];
  pagination: { limit: number; offset: number; total: number; hasMore: boolean };
}

type Editing = { detail: CocktailDetail | null; revision: number; saved: boolean; session: number };

export function CocktailManager({ initial }: { initial: InitialPage }) {
  const hydrated = useHydrated();
  const { call, expired, forbidden } = useCatalogApi();
  const list = useCatalogList<CocktailCard>("/api/v1/cocktails", { makeableOnly: "false" }, initial, call);
  const [editing, setEditing] = useState<Editing | null>(null);
  const [deleting, setDeleting] = useState<{ id: string; name: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [uploading, setUploading] = useState(false);
  const [leaving, setLeaving] = useState(false);

  // Bumped by every move between the list and an editor, so a late response cannot undo a later move.
  const session = useRef(0);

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
  };

  return (
    <Guarded expired={expired} forbidden={forbidden}>
      {error && (
        <p role="alert" className={errorClass}>
          {error}
        </p>
      )}
      {editing ? (
        <div className="space-y-4">
          <button type="button" className={buttonSecondary} onClick={() => (uploading ? setLeaving(true) : close())}>
            Back to list
          </button>
          <CocktailEditorForm
            key={`${editing.session}:${editing.revision}`}
            detail={editing.detail}
            saved={editing.saved}
            call={call}
            onSaved={(detail, keepForm) => {
              // The editor that sent the save may have been left while it was in flight.
              if (editing.session !== session.current) return list.reload();
              const revision = keepForm ? editing.revision : editing.revision + 1;
              setEditing({ detail, revision, saved: true, session: editing.session });
            }}
          />
          <CocktailGalleryManager
            key={editing.detail?.id ?? "new"}
            cocktailId={editing.detail?.id ?? null}
            initialPhotos={editing.detail?.photos ?? []}
            call={call}
            onUploading={(on) => {
              setUploading(on);
              if (!on) setLeaving(false);
            }}
          />
          {leaving && uploading && (
            <ConfirmModal
              title="A photo is still uploading"
              confirmLabel="Leave and cancel upload"
              busy={false}
              onConfirm={close}
              onCancel={() => setLeaving(false)}
            >
              <p>Leaving cancels the upload. A photo that was already sent may still be saved.</p>
            </ConfirmModal>
          )}
          {editing.detail && (
            <button
              type="button"
              className={buttonDanger}
              onClick={() => setDeleting({ id: editing.detail!.id, name: editing.detail!.name })}
            >
              Delete cocktail
            </button>
          )}
        </div>
      ) : (
        <>
          <button
            type="button"
            className={buttonPrimary}
            disabled={!hydrated}
            onClick={() => setEditing({ detail: null, revision: 0, saved: false, session: ++session.current })}
          >
            New Cocktail
          </button>
          <input
            type="search"
            aria-label="Search cocktails"
            placeholder="Search cocktails"
            maxLength={100}
            className={inputClass}
            disabled={!hydrated}
            value={list.text}
            onChange={(event) => list.setText(event.target.value)}
          />
          {list.error && (
            <p role="alert" className={errorClass}>
              {list.error}
            </p>
          )}
          {list.page.items.length === 0 && <p className="text-neutral-400">No cocktails found.</p>}
          <ul aria-label="Cocktails" className="grid grid-cols-1 gap-3 md:grid-cols-2">
            {list.page.items.map((cocktail) => (
              <li key={cocktail.id} className={cardClass}>
                <h2 className="break-words font-semibold">{cocktail.name}</h2>
                <div className="flex flex-wrap items-center gap-2">
                  <Badge on={cocktail.isMakeable}>{cocktail.isMakeable ? "Makeable" : "Unavailable"}</Badge>
                  <span className="text-sm text-neutral-400">
                    {cocktail.photoCount} {cocktail.photoCount === 1 ? "photo" : "photos"}
                  </span>
                </div>
                <div className="flex flex-wrap gap-2">
                  <button type="button" className={buttonSecondary} disabled={!hydrated} onClick={() => open(cocktail.id)}>
                    Edit
                  </button>
                  <button type="button" className={buttonDanger} disabled={!hydrated} onClick={() => setDeleting(cocktail)}>
                    Delete
                  </button>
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
          onDeleted={() => {
            clearDraft(draftKeys.cocktail(deleting.id));
            setDeleting(null);
            close();
          }}
        />
      )}
    </Guarded>
  );
}
