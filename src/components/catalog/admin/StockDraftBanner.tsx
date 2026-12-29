"use client";

import { useState } from "react";

import { Button, errorTextClass } from "@/components/ui";
import type { IngredientResource } from "@/modules/catalog/read-service";

import { describe } from "./api";
import { DRAFT_PREFIX, draftKeys, listDraftKeys, readDraft } from "./draft-storage";
import type { Call } from "./shared";
import type { SheetStep } from "./StockEditSheet";

type DraftKind = "new-ingredient" | "ingredient" | "new-bottle" | "bottle";

export interface StoredDraft {
  key: string;
  kind: DraftKind;
  /** The ingredient's id, or for `bottle` the bottle's; empty for a new ingredient. */
  id: string;
  label: string;
}

const DRAFT_KINDS: Record<DraftKind, string> = {
  "new-ingredient": "New ingredient",
  ingredient: "Ingredient edit",
  "new-bottle": "New bottle",
  bottle: "Bottle edit",
};

export function storedInventoryDrafts(): StoredDraft[] {
  const prefix = `${DRAFT_PREFIX}inventory:`;
  return listDraftKeys().flatMap((key) => {
    if (!key.startsWith(prefix)) return [];
    const [kind, id = ""] = key.slice(prefix.length).split(":");
    if (!kind || !(kind in DRAFT_KINDS) || (!id && key !== draftKeys.newIngredient)) return [];
    const value = readDraft<{ name: string; brandName: string }>(key);
    return [{ key, kind: kind as DraftKind, id, label: value?.brandName || value?.name || "" }];
  });
}

/** The step that holds the draft's form, if `ingredient` is the record it belongs to. */
export function draftStep(draft: StoredDraft, ingredient: IngredientResource): SheetStep | null {
  if (draft.kind === "bottle") {
    return ingredient.bottles?.some((bottle) => bottle.id === draft.id)
      ? { name: "bottle", id: ingredient.id, bottleId: draft.id, fromList: true }
      : null;
  }
  if (draft.kind === "new-ingredient" || ingredient.id !== draft.id) return null;
  return { name: draft.kind, id: ingredient.id };
}

/** The record whose Sheet holds the draft's form. No route reads one bottle, so bottles are paged. */
async function findIngredient(draft: StoredDraft, call: Call) {
  let ingredientId = draft.kind === "bottle" ? null : draft.id;
  for (let offset = 0; !ingredientId; offset += 100) {
    const page = await call<{ items: { id: string; ingredientId: string }[]; pagination: { hasMore: boolean } }>(
      `/api/v1/bottles?limit=100&offset=${offset}`,
    );
    if (!page.ok) return page;
    ingredientId = page.data.items.find((bottle) => bottle.id === draft.id)?.ingredientId ?? null;
    if (!ingredientId && !page.data.pagination.hasMore) return null;
  }
  return call<IngredientResource>(`/api/v1/ingredients/${ingredientId}`);
}

export function DraftBanner({
  drafts,
  call,
  onResume,
  onDiscard,
}: {
  drafts: StoredDraft[];
  call: Call;
  /** `ingredient` is absent for a new one. */
  onResume: (step: SheetStep, ingredient?: IngredientResource) => void;
  onDiscard: (draft: StoredDraft) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (drafts.length === 0) return null;

  async function resume(draft: StoredDraft) {
    setError(null);
    if (draft.kind === "new-ingredient") return onResume({ name: "new" });
    setBusy(true);
    const result = await findIngredient(draft, call);
    setBusy(false);
    if (result && !result.ok && result.status !== 404) return setError(describe(result));
    const step = result?.ok ? draftStep(draft, result.data) : null;
    if (!result?.ok || !step) return setError("That record no longer exists. Discard the draft.");
    onResume(step, result.data);
  }

  return (
    <section aria-label="Unsaved inventory drafts" className="space-y-2 rounded-xl border border-warn-border bg-warn-tint p-4">
      <h2 className="font-semibold">Resume unsaved inventory draft</h2>
      <ul className="space-y-2">
        {drafts.map((draft) => {
          const title = `${DRAFT_KINDS[draft.kind]}${draft.label && `: ${draft.label}`}`;
          return (
            <li key={draft.key} className="flex flex-wrap items-center justify-between gap-2">
              <p className="min-w-0 break-words text-sm text-ink-muted">{title}</p>
              <div className="flex gap-2">
                <Button aria-label={`Resume ${title}`} disabled={busy} onClick={() => resume(draft)}>
                  Resume
                </Button>
                <Button
                  aria-label={`Discard ${title}`}
                  disabled={busy}
                  onClick={() => {
                    setError(null);
                    onDiscard(draft);
                  }}
                >
                  Discard
                </Button>
              </div>
            </li>
          );
        })}
      </ul>
      {error && (
        <p role="alert" className={errorTextClass}>
          {error}
        </p>
      )}
    </section>
  );
}
