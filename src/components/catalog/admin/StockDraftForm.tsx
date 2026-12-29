"use client";

import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";

import { Button, errorTextClass, inputFieldClass } from "@/components/ui";

import { describe, type Failure } from "./api";
import { clearDraft, draftWipes, readDraft, writeDraft } from "./draft-storage";
import { keepEdits } from "./inventory-draft-helpers";
import { Field, isSignedOut, RestoredBanner, useDraft, type Call } from "./shared";
import { categoryLabel } from "./stock-helpers";

/** Deleting something a recipe uses: name every Cocktail in the way. */
function ReferenceConflict({ failure, verb }: { failure: Failure; verb: string }) {
  const { referencingCocktails = [], stockedBottleCount = 0 } = failure.details;
  return (
    <div role="alert" className="space-y-1 rounded-lg border border-danger-border bg-danger/12 p-3 text-sm">
      {referencingCocktails.length > 0 && (
        <>
          <p>Cannot delete — {verb}:</p>
          <ul>
            {referencingCocktails.map((cocktail) => (
              <li key={cocktail.id}>
                <a className="inline-flex min-h-[44px] min-w-[44px] items-center break-all underline" href="/admin/cocktails">
                  {cocktail.name}
                </a>
              </li>
            ))}
          </ul>
        </>
      )}
      {stockedBottleCount > 0 && (
        <p>
          Cannot delete — it still has {stockedBottleCount} stocked {stockedBottleCount === 1 ? "bottle" : "bottles"}.
        </p>
      )}
    </div>
  );
}

export function Problem({
  failure,
  verb = "used by",
  draft = false,
}: {
  failure: Failure | null;
  verb?: string;
  /** The failed action was a form whose fields are stored. */
  draft?: boolean;
}) {
  if (!failure) return null;
  if (failure.code === "REFERENCE_CONFLICT") return <ReferenceConflict failure={failure} verb={verb} />;
  return (
    <p role="alert" className={errorTextClass}>
      {isSignedOut(failure) ? `Not saved. ${draft ? "Your draft is kept." : "Sign in again."}` : describe(failure)}
    </p>
  );
}

/** A create or edit form whose fields are kept as a draft until the save succeeds. */
export function DraftForm<T extends object, R = unknown>({
  label,
  draftKey,
  baseline,
  call,
  url,
  method,
  body,
  onSaved,
  onSaveSettled,
  onBusy,
  onFailedOffScreen,
  onCancel,
  updatedAt,
  savedForm,
  savedUpdatedAt,
  keptMessage,
  children,
}: {
  label: string;
  draftKey: string;
  baseline: T;
  call: Call;
  url: string;
  method: "POST" | "PATCH";
  body: (value: T) => object;
  /** `keepForm`: newer edits are in the form, so it must stay open. `onScreen`: the form is still shown. */
  onSaved: (data: R, keepForm: boolean, onScreen: boolean) => void;
  /** Called once a save has answered and the stored drafts are up to date. */
  onSaveSettled: () => void;
  /** A new record is being created, so the form must not be left. */
  onBusy?: (busy: boolean) => void;
  /** A save was refused after the form had left the screen, where its own error cannot show. */
  onFailedOffScreen: (failure: Failure) => void;
  onCancel: () => void;
  /** Of the record being edited. */
  updatedAt?: string;
  /** The saved record's fields and version, for an edit: what was typed during the save is kept over them. */
  savedForm?: (data: R) => T;
  savedUpdatedAt?: (data: R) => string;
  keptMessage?: string;
  children: (value: T, set: (patch: Partial<T>) => void) => ReactNode;
}) {
  const [busy, setBusy] = useState(false);
  const draft = useDraft<T>(draftKey, baseline, updatedAt, busy);
  const [failure, setFailure] = useState<Failure | null>(null);
  const [keptEdits, setKeptEdits] = useState(false);
  const latest = useRef(draft.value);
  useLayoutEffect(() => {
    latest.current = draft.value;
  });
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  async function save() {
    const submitted = draft.value;
    const wipes = draftWipes();
    setBusy(true);
    onBusy?.(true);
    setFailure(null);
    setKeptEdits(false);
    const result = await call<R>(url, method, body(submitted));
    setBusy(false);
    onBusy?.(false);
    if (!result.ok) {
      // With no readable response (status 0 or 2xx) the server may have saved, so only a rejection drops the revert.
      if (!mounted.current && result.status >= 400) draft.dropReverted(latest.current);
      if (!mounted.current) onFailedOffScreen(result);
      onSaveSettled();
      return setFailure(result);
    }
    // Once off screen, only touch storage that still holds what this form last did: a remounted form may
    // have newer typing there, and a discard or sign-out may have emptied it.
    const owns = mounted.current || JSON.stringify(readDraft(draftKey)) === JSON.stringify(latest.current);
    if (owns) clearDraft(draftKey);
    let keepForm = false;
    if (savedForm && savedUpdatedAt) {
      const server = savedForm(result.data);
      const merged = keepEdits(latest.current, submitted, server);
      // Not if every draft was wiped meanwhile (sign-out, role loss): nothing may be written back.
      const unsaved =
        owns &&
        wipes === draftWipes() &&
        JSON.stringify(latest.current) !== JSON.stringify(submitted) &&
        JSON.stringify(merged) !== JSON.stringify(server);
      if (unsaved && mounted.current) {
        draft.rebase(server, savedUpdatedAt(result.data));
        draft.setValue((current) => keepEdits(current, submitted, server));
        setKeptEdits(true);
        keepForm = true;
      } else if (unsaved) writeDraft(draftKey, merged, savedUpdatedAt(result.data));
    }
    onSaveSettled();
    onSaved(result.data, keepForm, mounted.current);
  }

  const fields = children(draft.value, draft.set);

  return (
    <form
      aria-label={label}
      noValidate
      className="space-y-3"
      onSubmit={(event) => {
        event.preventDefault();
        void save();
      }}
    >
      <RestoredBanner
        restored={draft.restored && !busy}
        savedAt={draft.savedAt}
        stale={draft.stale}
        onDiscard={() => {
          draft.discard();
          setKeptEdits(false);
        }}
      />
      {/* A new record has nothing to keep later typing against, so it is locked while it saves. */}
      {method === "POST" ? (
        <fieldset disabled={busy} className="min-w-0 space-y-3">
          {fields}
        </fieldset>
      ) : (
        fields
      )}
      {/* Mounted before it has anything to say, like the toast's live region. */}
      {method === "PATCH" && (
        <p role="status" className={keptEdits ? "text-sm text-ready" : "sr-only"}>
          {keptEdits && keptMessage}
        </p>
      )}
      <Problem failure={failure} draft />
      <div className="flex flex-wrap gap-2">
        <Button type="submit" variant="primary" disabled={busy}>
          {busy ? "Saving…" : "Save"}
        </Button>
        <Button
          disabled={busy}
          onClick={() => {
            clearDraft(draftKey);
            onCancel();
          }}
        >
          Cancel
        </Button>
      </div>
    </form>
  );
}

export type IngredientForm = { name: string; category: string };
export type BottleForm = { brandName: string; inStock: boolean; note: string };

export function ingredientFields(categories: readonly string[]) {
  return function Fields(value: IngredientForm, set: (patch: Partial<IngredientForm>) => void) {
    return (
      <>
        <Field label="Name">
          <input maxLength={100} className={inputFieldClass} value={value.name} onChange={(e) => set({ name: e.target.value })} />
        </Field>
        <Field label="Category">
          <select className={inputFieldClass} value={value.category} onChange={(e) => set({ category: e.target.value })}>
            {categories.map((category) => (
              <option key={category} value={category}>
                {categoryLabel(category)}
              </option>
            ))}
          </select>
        </Field>
      </>
    );
  };
}

export function bottleFields(value: BottleForm, set: (patch: Partial<BottleForm>) => void) {
  return (
    <>
      <Field label="Brand name">
        <input
          maxLength={120}
          className={inputFieldClass}
          value={value.brandName}
          onChange={(e) => set({ brandName: e.target.value })}
        />
      </Field>
      <Field label="Note (optional)">
        <input maxLength={200} className={inputFieldClass} value={value.note} onChange={(e) => set({ note: e.target.value })} />
      </Field>
    </>
  );
}
