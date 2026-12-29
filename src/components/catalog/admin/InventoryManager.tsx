"use client";

import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";

import { Pager, useHydrated } from "@/components/access/ui";
import { countPhrase } from "@/components/access/format";
import {
  Badge,
  Button,
  CheckIcon,
  ConfirmDialog,
  errorTextClass,
  type FocusRef,
  inputFieldClass,
  surfaceCardClass,
  useToast,
} from "@/components/ui";
import type { IngredientResource, StockedBottleSummary } from "@/modules/catalog/read-service";

import { describe, type Failure } from "./api";
import { clearDraft, DRAFT_PREFIX, draftKeys, draftWipes, listDraftKeys, readDraft, writeDraft } from "./draft-storage";
import { keepEdits, reconcileResumed } from "./inventory-draft-helpers";
import {
  Field,
  Guarded,
  isSignedOut,
  RestoredBanner,
  useCatalogApi,
  useCatalogList,
  useDraft,
  type Call,
} from "./shared";

const card = `space-y-3 ${surfaceCardClass}`;

interface InitialPage {
  items: IngredientResource[];
  pagination: { limit: number; offset: number; total: number; hasMore: boolean };
}

const categoryLabel = (category: string) => category.replaceAll("_", " ");

const affected = (count: number) => `Saved. ${countPhrase([count, "drink"]) || "No drinks"} affected.`;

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

function Problem({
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

interface StockResponse {
  affectedMakeableCocktailCount: number;
}
type BottleResponse = StockResponse & { bottle: StockedBottleSummary };

type Apply = (change: (current: IngredientResource) => IngredientResource) => void;

/**
 * The parent's stock is derived from its bottles here rather than taken from the response, so sibling
 * changes that answer out of order cannot overwrite each other.
 */
function withBottles(ingredient: IngredientResource, bottles: StockedBottleSummary[]): IngredientResource {
  const inStockBottleCount = bottles.filter((bottle) => bottle.inStock).length;
  return {
    ...ingredient,
    bottles,
    bottleCount: bottles.length,
    inStockBottleCount,
    stockMode: bottles.length > 0 ? "bottle_derived" : "direct",
    // Gaining a first bottle or losing the last one clears the direct flag (DOM-004).
    directInStock: false,
    inStock: inStockBottleCount > 0,
  };
}

const changeBottle = (id: string, patch: Partial<StockedBottleSummary>) => (ingredient: IngredientResource) =>
  withBottles(
    ingredient,
    (ingredient.bottles ?? []).map((bottle) => (bottle.id === id ? { ...bottle, ...patch } : bottle)),
  );

function StockToggle<T extends StockResponse>({
  name,
  inStock,
  url,
  call,
  onDone,
}: {
  name: string;
  inStock: boolean;
  url: string;
  call: Call;
  onDone: (data: T) => void;
}) {
  const hydrated = useHydrated();
  // The requested value, shown at once and dropped again if the server refuses it.
  const [pending, setPending] = useState<boolean | null>(null);
  const [failure, setFailure] = useState<Failure | null>(null);
  const shown = pending ?? inStock;

  async function toggle() {
    setPending(!inStock);
    setFailure(null);
    const result = await call<T>(url, "PUT", { inStock: !inStock });
    if (result.ok) onDone(result.data);
    else setFailure(result);
    setPending(null);
  }

  return (
    <div className="space-y-1">
      <Button
        aria-pressed={shown}
        aria-label={`${name}: ${shown ? "In stock" : "Out of stock"}`}
        className="min-w-36"
        disabled={!hydrated || pending !== null}
        onClick={toggle}
      >
        {shown && <CheckIcon className="text-ready" />}
        <span className={shown ? "text-ready" : "text-ink-muted"}>{shown ? "In stock" : "Out of stock"}</span>
      </Button>
      <Problem failure={failure} />
    </div>
  );
}

/** A create or edit form whose fields are kept as a draft until the save succeeds. */
function DraftForm<T extends object, R = unknown>({
  label,
  draftKey,
  baseline,
  call,
  url,
  method,
  body,
  onSaved,
  onSaveSettled,
  onCancel,
  updatedAt,
  savedForm,
  savedUpdatedAt,
  keptMessage,
  standalone = false,
  children,
}: {
  label: string;
  draftKey: string;
  baseline: T;
  call: Call;
  url: string;
  method: "POST" | "PATCH";
  body: (value: T) => object;
  /** `keepForm`: newer edits are in the form, so it must stay open. */
  onSaved: (data: R, keepForm: boolean) => void;
  /** Called once a save has answered and the stored drafts are up to date. */
  onSaveSettled: () => void;
  onCancel: () => void;
  /** Of the record being edited. */
  updatedAt?: string;
  /** The saved record's fields and version, for an edit: what was typed during the save is kept over them. */
  savedForm?: (data: R) => T;
  savedUpdatedAt?: (data: R) => string;
  keptMessage?: string;
  /** Not inside a card: it gets a card of its own and the page's primary button. */
  standalone?: boolean;
  children: (value: T, set: (patch: Partial<T>) => void) => ReactNode;
}) {
  const draft = useDraft<T>(draftKey, baseline, updatedAt);
  const [busy, setBusy] = useState(false);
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
    setFailure(null);
    setKeptEdits(false);
    const result = await call<R>(url, method, body(submitted));
    setBusy(false);
    if (!result.ok) {
      onSaveSettled();
      return setFailure(result);
    }
    // Once off screen, only touch storage that still holds what this form last did: a remounted card may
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
    onSaved(result.data, keepForm);
  }

  const fields = children(draft.value, draft.set);
  const banner = (
    <RestoredBanner
      restored={draft.restored && !busy}
      savedAt={draft.savedAt}
      stale={draft.stale}
      onDiscard={() => {
        draft.discard();
        setKeptEdits(false);
      }}
    />
  );

  return (
    <form
      aria-label={label}
      noValidate
      className={standalone ? `space-y-3 ${surfaceCardClass}` : "space-y-3 border-t border-border-subtle pt-3"}
      onSubmit={(event) => {
        event.preventDefault();
        void save();
      }}
    >
      <p className="break-words font-medium">{label}</p>
      {banner}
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
        <Button type="submit" variant={standalone ? "primary" : "secondary"} disabled={busy}>
          {busy ? "Saving…" : "Save"}
        </Button>
        <Button
          variant={standalone ? "secondary" : "ghost"}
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

type IngredientForm = { name: string; category: string };
type BottleForm = { brandName: string; inStock: boolean; note: string };

function ingredientFields(categories: readonly string[]) {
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

function bottleFields(value: BottleForm, set: (patch: Partial<BottleForm>) => void) {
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

interface CardProps {
  ingredient: IngredientResource;
  categories: readonly string[];
  call: Call;
  toast: (message: string) => void;
  /** Where focus goes when this card is deleted. */
  listRef: FocusRef;
  /** Writes a confirmed change into this ingredient's card. */
  apply: Apply;
  onDeleted: () => void;
  onSaveSettled: () => void;
}

function BottleRow({
  bottle,
  ingredient,
  call,
  toast,
  apply,
  onSaveSettled,
  cardHeading,
}: CardProps & { bottle: StockedBottleSummary; cardHeading: FocusRef }) {
  // Server-rendered like its card, so the stored draft is looked for after hydration.
  const [editing, setEditing] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<Failure | null>(null);
  const last = ingredient.bottleCount === 1;

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- stored drafts can only be read after hydration
    if (listDraftKeys().includes(draftKeys.bottle(bottle.id))) setEditing(true);
  }, [bottle.id]);

  async function remove() {
    setBusy(true);
    setFailure(null);
    const result = await call<{ revertedToDirectOutOfStock: boolean }>(`/api/v1/bottles/${bottle.id}`, "DELETE");
    setBusy(false);
    setConfirming(false);
    if (!result.ok) return setFailure(result);
    clearDraft(draftKeys.bottle(bottle.id));
    toast(
      result.data.revertedToDirectOutOfStock
        ? `Bottle deleted. ${ingredient.name} is now tracked directly and Out of Stock.`
        : "Bottle deleted.",
    );
    apply((current) =>
      withBottles(
        current,
        (current.bottles ?? []).filter((other) => other.id !== bottle.id),
      ),
    );
  }

  return (
    <li className="space-y-2 py-3">
      <p className="break-words font-medium">{bottle.brandName}</p>
      {bottle.note && <p className="break-words text-sm text-ink-muted">{bottle.note}</p>}
      <StockToggle<BottleResponse>
        name={bottle.brandName}
        inStock={bottle.inStock}
        url={`/api/v1/bottles/${bottle.id}/stock`}
        call={call}
        onDone={(data) => {
          const { inStock, updatedAt } = data.bottle;
          apply((current) => ({ ...changeBottle(bottle.id, { inStock, updatedAt })(current), updatedAt }));
          toast(affected(data.affectedMakeableCocktailCount));
        }}
      />
      <div className="flex flex-wrap gap-2">
        <Button
          aria-label={`Edit ${bottle.brandName}`}
          onClick={() => setEditing(true)}
        >
          Edit
        </Button>
        <Button
          aria-label={`Delete ${bottle.brandName}`}
          variant="danger"
          onClick={() => setConfirming(true)}
        >
          Delete
        </Button>
      </div>
      {editing && (
        <DraftForm<BottleForm, BottleResponse>
          label={`Edit bottle ${bottle.brandName}`}
          draftKey={draftKeys.bottle(bottle.id)}
          baseline={{ brandName: bottle.brandName, inStock: bottle.inStock, note: bottle.note ?? "" }}
          updatedAt={bottle.updatedAt}
          call={call}
          url={`/api/v1/bottles/${bottle.id}`}
          method="PATCH"
          // Stock is left to the toggle, so an old draft cannot undo a later tap.
          body={({ brandName, note }) => ({ brandName, note })}
          savedForm={({ bottle: saved }) => ({
            brandName: saved.brandName,
            inStock: saved.inStock,
            note: saved.note ?? "",
          })}
          savedUpdatedAt={(data) => data.bottle.updatedAt}
          keptMessage="Bottle saved. Changes made while saving are not saved yet."
          onSaveSettled={onSaveSettled}
          onSaved={(data, keepForm) => {
            const { brandName, note, updatedAt } = data.bottle;
            apply((current) => ({ ...changeBottle(bottle.id, { brandName, note, updatedAt })(current), updatedAt }));
            if (keepForm) return;
            setEditing(false);
            toast("Bottle saved.");
          }}
          onCancel={() => setEditing(false)}
        >
          {bottleFields}
        </DraftForm>
      )}
      <Problem failure={failure} verb="pinned by" />
      {confirming && (
        <ConfirmDialog
          fallbackFocusRef={cardHeading}
          title={`Delete ${bottle.brandName}?`}
          confirmLabel="Delete bottle"
          busy={busy}
          onConfirm={remove}
          onCancel={() => setConfirming(false)}
        >
          <p className="break-words">
            {last
              ? `Deleting the last bottle under ${ingredient.name} will revert ${ingredient.name} to direct tracking and default it to Out of Stock.`
              : "This removes the bottle from inventory."}
          </p>
        </ConfirmDialog>
      )}
    </li>
  );
}

function IngredientCard(props: CardProps) {
  const { ingredient, categories, call, toast, apply, onDeleted, onSaveSettled, listRef } = props;
  const heading = useRef<HTMLHeadingElement>(null);
  // Set on delete: the card leaves only when the list has reloaded.
  const afterDelete = useRef<HTMLElement | null>(null);
  const hydrated = useHydrated();
  // A card can be server-rendered, so stored drafts are only looked for after hydration.
  const [editing, setEditing] = useState(false);
  const [adding, setAdding] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<Failure | null>(null);
  const direct = ingredient.stockMode === "direct";

  useEffect(() => {
    const keys = listDraftKeys();
    // eslint-disable-next-line react-hooks/set-state-in-effect -- stored drafts can only be read after hydration
    if (keys.includes(draftKeys.ingredient(ingredient.id))) setEditing(true);
    if (keys.includes(draftKeys.newBottle(ingredient.id))) setAdding(true);
  }, [ingredient.id]);

  async function remove() {
    setBusy(true);
    setFailure(null);
    const result = await call(`/api/v1/ingredients/${ingredient.id}`, "DELETE");
    setBusy(false);
    if (result.ok) afterDelete.current = listRef.current;
    setConfirming(false);
    if (!result.ok) return setFailure(result);
    clearDraft(draftKeys.ingredient(ingredient.id));
    clearDraft(draftKeys.newBottle(ingredient.id));
    toast(`${ingredient.name} deleted.`);
    onDeleted();
  }

  return (
    <li aria-label={ingredient.name} className={card}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 ref={heading} tabIndex={-1} className="min-w-0 break-words font-semibold">
          {ingredient.name}
        </h2>
        <div className="flex flex-wrap gap-1">
          <Badge>{categoryLabel(ingredient.category)}</Badge>
        </div>
      </div>
      {direct ? (
        <StockToggle<StockResponse & IngredientResource>
          name={ingredient.name}
          inStock={ingredient.inStock}
          url={`/api/v1/ingredients/${ingredient.id}/stock`}
          call={call}
          onDone={({ inStock, directInStock, updatedAt, affectedMakeableCocktailCount }) => {
            apply((current) => ({ ...current, inStock, directInStock, updatedAt }));
            toast(affected(affectedMakeableCocktailCount));
          }}
        />
      ) : (
        <p>
          <Badge tone={ingredient.inStock ? "ready" : "warn"}>
            {ingredient.inStock ? "In stock" : "Out of stock"} — {ingredient.inStockBottleCount} of{" "}
            {ingredient.bottleCount} {ingredient.bottleCount === 1 ? "bottle" : "bottles"}
          </Badge>
        </p>
      )}
      {!!ingredient.bottles?.length && (
        <ul aria-label={`${ingredient.name} bottles`} className="divide-y divide-border-subtle border-t border-border-subtle">
          {ingredient.bottles.map((bottle) => (
            <BottleRow key={bottle.id} {...props} bottle={bottle} cardHeading={heading} />
          ))}
        </ul>
      )}
      <div className="flex flex-wrap gap-2">
        <Button
          className="w-full md:w-auto"
          disabled={!hydrated}
          onClick={() => setAdding(true)}
        >
          Add bottle
        </Button>
        <Button
          aria-label={`Edit ${ingredient.name}`}
          disabled={!hydrated}
          onClick={() => setEditing(true)}
        >
          Edit
        </Button>
        <Button
          aria-label={`Delete ${ingredient.name}`}
          variant="danger"
          disabled={!hydrated}
          onClick={() => setConfirming(true)}
        >
          Delete
        </Button>
      </div>
      {adding && (
        <DraftForm<BottleForm, BottleResponse>
          label={`New bottle under ${ingredient.name}`}
          draftKey={draftKeys.newBottle(ingredient.id)}
          baseline={{ brandName: "", inStock: true, note: "" }}
          call={call}
          url={`/api/v1/ingredients/${ingredient.id}/bottles`}
          method="POST"
          body={(value) => value}
          onSaveSettled={onSaveSettled}
          onSaved={({ bottle, affectedMakeableCocktailCount }) => {
            setAdding(false);
            apply((current) => ({
              ...withBottles(
                current,
                [...(current.bottles ?? []), bottle].sort((a, b) => a.brandName.localeCompare(b.brandName, "en") || a.id.localeCompare(b.id)),
              ),
              updatedAt: bottle.updatedAt,
            }));
            toast(affected(affectedMakeableCocktailCount));
          }}
          onCancel={() => setAdding(false)}
        >
          {(value, set) => (
            <>
              {bottleFields(value, set)}
              <Button
                aria-pressed={value.inStock}
                onClick={() => set({ inStock: !value.inStock })}
              >
                {value.inStock && <CheckIcon className="text-ready" />}
                {value.inStock ? "Starts in stock" : "Starts out of stock"}
              </Button>
            </>
          )}
        </DraftForm>
      )}
      {editing && (
        <DraftForm<IngredientForm, IngredientResource>
          label={`Edit ingredient ${ingredient.name}`}
          draftKey={draftKeys.ingredient(ingredient.id)}
          baseline={{ name: ingredient.name, category: ingredient.category }}
          updatedAt={ingredient.updatedAt}
          call={call}
          url={`/api/v1/ingredients/${ingredient.id}`}
          method="PATCH"
          body={({ name, category }) => ({ name, category })}
          savedForm={({ name, category }) => ({ name, category })}
          savedUpdatedAt={(data) => data.updatedAt}
          keptMessage="Ingredient saved. Changes made while saving are not saved yet."
          onSaveSettled={onSaveSettled}
          onSaved={({ name, category, updatedAt }, keepForm) => {
            apply((current) => ({ ...current, name, category, updatedAt }));
            if (keepForm) return;
            setEditing(false);
            toast("Ingredient saved.");
          }}
          onCancel={() => setEditing(false)}
        >
          {ingredientFields(categories)}
        </DraftForm>
      )}
      <Problem failure={failure} />
      {confirming && (
        <ConfirmDialog
          returnFocusRef={afterDelete}
          fallbackFocusRef={listRef}
          title={`Delete ${ingredient.name}?`}
          confirmLabel="Delete ingredient"
          busy={busy}
          onConfirm={remove}
          onCancel={() => setConfirming(false)}
        >
          <p className="break-words">This removes the ingredient from inventory.</p>
        </ConfirmDialog>
      )}
    </li>
  );
}

type DraftKind = "ingredient" | "new-bottle" | "bottle";

interface StoredDraft {
  key: string;
  kind: DraftKind;
  /** The ingredient's id, or for `bottle` the bottle's. */
  id: string;
  label: string;
}

const DRAFT_KINDS: Record<DraftKind, string> = {
  ingredient: "Ingredient edit",
  "new-bottle": "New bottle",
  bottle: "Bottle edit",
};

/** Drafts that belong to an existing record; the new-ingredient form is on every page. */
function storedInventoryDrafts(): StoredDraft[] {
  const prefix = `${DRAFT_PREFIX}inventory:`;
  return listDraftKeys().flatMap((key) => {
    if (!key.startsWith(prefix)) return [];
    const [kind, id] = key.slice(prefix.length).split(":");
    if (!id || !kind || !(kind in DRAFT_KINDS)) return [];
    const value = readDraft<{ name: string; brandName: string }>(key);
    return [{ key, kind: kind as DraftKind, id, label: value?.brandName || value?.name || "" }];
  });
}

const isShown = (draft: StoredDraft, shown: IngredientResource[]) =>
  draft.kind === "bottle"
    ? shown.some((ingredient) => ingredient.bottles?.some((bottle) => bottle.id === draft.id))
    : shown.some((ingredient) => ingredient.id === draft.id);

/** The ingredient whose card holds the draft's form. No route reads one bottle, so bottles are paged. */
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

function DraftBanner({
  drafts,
  call,
  onResume,
  onDiscard,
}: {
  drafts: StoredDraft[];
  call: Call;
  onResume: (ingredient: IngredientResource) => void;
  onDiscard: (draft: StoredDraft) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (drafts.length === 0) return null;

  async function resume(draft: StoredDraft) {
    setBusy(true);
    setError(null);
    const result = await findIngredient(draft, call);
    setBusy(false);
    if (result?.ok) return onResume(result.data);
    setError(
      !result || result.status === 404
        ? "That record no longer exists. Discard the draft."
        : describe(result),
    );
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
                <Button
                  aria-label={`Resume ${title}`}
                  disabled={busy}
                  onClick={() => resume(draft)}
                >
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

export function InventoryManager({ initial, categories }: { initial: InitialPage; categories: readonly string[] }) {
  const hydrated = useHydrated();
  const { call, expired, forbidden } = useCatalogApi();
  const list = useCatalogList<IngredientResource>("/api/v1/ingredients", { includeBottles: "true" }, initial, call);
  const [adding, setAdding] = useState(false);
  const toaster = useToast();
  const listRef = useRef<HTMLUListElement>(null);
  const notify = (message: string) => void toaster.show({ message, durationMs: 8000 });
  const { setPage } = list;
  const [drafts, setDrafts] = useState<StoredDraft[]>([]);
  // Cards brought up from the banner, for records the current page does not hold.
  const [resumed, setResumed] = useState<IngredientResource[]>([]);
  const extra = resumed.filter((one) => !list.page.items.some((item) => item.id === one.id));

  // Read again whenever other cards are shown, since leaving a card leaves its draft behind.
  // eslint-disable-next-line react-hooks/set-state-in-effect -- stored drafts can only be read after hydration
  useEffect(() => setDrafts(storedInventoryDrafts()), [list.page.items, resumed]);
  // A save can answer after its card has left the screen, changing the draft without changing either list.
  const refreshDrafts = useCallback(() => setDrafts(storedInventoryDrafts()), []);

  // A resumed card that shows up on the list takes its newer record, and keeps it after leaving again.
  // eslint-disable-next-line react-hooks/set-state-in-effect -- follows each list response
  useEffect(() => setResumed((current) => reconcileResumed(current, list.page.items)), [list.page.items]);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- stored drafts can only be read after hydration
    if (listDraftKeys().includes(draftKeys.newIngredient)) setAdding(true);
  }, []);

  const removed = (id: string) => () => {
    setResumed((current) => current.filter((one) => one.id !== id));
    list.reload();
  };

  // Changed in place, so a card does not jump or vanish under the finger that just tapped it.
  const apply = useCallback(
    (id: string, change: Parameters<Apply>[0]) => {
      const changed = (items: IngredientResource[]) => items.map((item) => (item.id === id ? change(item) : item));
      setPage((page) => ({ ...page, items: changed(page.items) }));
      setResumed(changed);
    },
    [setPage],
  );

  return (
    <Guarded expired={expired} forbidden={forbidden}>
        {adding ? (
          <DraftForm<IngredientForm>
            standalone
            label="New ingredient"
            draftKey={draftKeys.newIngredient}
            baseline={{ name: "", category: "spirit" }}
            call={call}
            url="/api/v1/ingredients"
            method="POST"
            body={(value) => value}
            onSaveSettled={refreshDrafts}
            onSaved={() => {
              setAdding(false);
              notify("Ingredient added.");
              list.reload();
            }}
            onCancel={() => setAdding(false)}
          >
            {ingredientFields(categories)}
          </DraftForm>
        ) : (
          <Button variant="primary" disabled={!hydrated} onClick={() => setAdding(true)}>
            New ingredient
          </Button>
        )}
        <DraftBanner
          drafts={drafts.filter((draft) => !isShown(draft, [...list.page.items, ...extra]))}
          call={call}
          onResume={(ingredient) => setResumed((current) => [...current.filter((one) => one.id !== ingredient.id), ingredient])}
          onDiscard={(draft) => {
            clearDraft(draft.key);
            setDrafts(storedInventoryDrafts());
          }}
        />
        {extra.length > 0 && (
          <ul aria-label="Resumed drafts" className="grid grid-cols-1 items-start gap-3 md:grid-cols-2">
            {extra.map((ingredient) => (
              <IngredientCard
                key={ingredient.id}
                ingredient={ingredient}
                categories={categories}
                call={call}
                listRef={listRef}
                toast={notify}
                apply={(change) => apply(ingredient.id, change)}
                onSaveSettled={refreshDrafts}
                onDeleted={removed(ingredient.id)}
              />
            ))}
          </ul>
        )}
        <div className="grid grid-cols-1 gap-2 md:grid-cols-3">
          <input
            type="search"
            aria-label="Search ingredients"
            placeholder="Search ingredients"
            maxLength={100}
            className={inputFieldClass}
            disabled={!hydrated}
            value={list.text}
            onChange={(event) => list.setText(event.target.value)}
          />
          <select
            aria-label="Category"
            className={inputFieldClass}
            disabled={!hydrated}
            value={list.filters.category ?? ""}
            onChange={(event) => list.setFilter("category", event.target.value)}
          >
            <option value="">All categories</option>
            {categories.map((category) => (
              <option key={category} value={category}>
                {categoryLabel(category)}
              </option>
            ))}
          </select>
          <select
            aria-label="Stock status"
            className={inputFieldClass}
            disabled={!hydrated}
            value={list.filters.inStock ?? ""}
            onChange={(event) => list.setFilter("inStock", event.target.value)}
          >
            <option value="">All</option>
            <option value="true">In stock</option>
            <option value="false">Out of stock</option>
          </select>
        </div>
        {list.error && (
          <p role="alert" className={errorTextClass}>
            {list.error}
          </p>
        )}
        {list.page.items.length === 0 && <p className="text-ink-muted">No ingredients found.</p>}
        <ul ref={listRef} tabIndex={-1} aria-label="Ingredients" className="grid grid-cols-1 items-start gap-3 md:grid-cols-2">
          {list.page.items.map((ingredient) => (
            <IngredientCard
              key={ingredient.id}
              ingredient={ingredient}
              categories={categories}
              call={call}
              listRef={listRef}
                toast={notify}
              apply={(change) => apply(ingredient.id, change)}
              onDeleted={removed(ingredient.id)}
              onSaveSettled={refreshDrafts}
            />
          ))}
        </ul>
        <Pager page={list.page} move={list.move} />
    </Guarded>
  );
}
