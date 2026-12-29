"use client";

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";

import { Pager, useHydrated } from "@/components/access/ui";
import {
  Button,
  Chip,
  describeActionError,
  errorTextClass,
  inputFieldClass,
  surfaceCardClass,
  textClass,
  useToast,
} from "@/components/ui";
import type { IngredientResource, StockedBottleSummary } from "@/modules/catalog/read-service";

import { describe } from "./api";
import { clearDraft } from "./draft-storage";
import { reconcileResumed } from "./inventory-draft-helpers";
import { Guarded, isSignedOut, useCatalogApi, useCatalogList } from "./shared";
import { changeBottle, groupByShelf, readyPhrase, SHELVES, stockMessage } from "./stock-helpers";
import { DraftBanner, draftStep, storedInventoryDrafts, type StoredDraft } from "./StockDraftBanner";
import { StockEditSheet, stepDraftKey, type SheetStep } from "./StockEditSheet";
import { StockRow } from "./StockRow";

interface InitialPage {
  items: IngredientResource[];
  pagination: { limit: number; offset: number; total: number; hasMore: boolean };
}

interface HeaderCounts {
  makeableCocktailCount: number;
  outOfStockIngredientCount: number;
}

type Change = (current: IngredientResource) => IngredientResource;

interface Total {
  pagination: { total: number };
}

export function InventoryManager({
  initial,
  counts: initialCounts,
  categories,
}: {
  initial: InitialPage;
  counts: HeaderCounts;
  categories: readonly string[];
}) {
  const hydrated = useHydrated();
  const { call, expired, forbidden } = useCatalogApi();
  const list = useCatalogList<IngredientResource>(
    "/api/v1/ingredients",
    { includeBottles: "true", sort: "category" },
    initial,
    call,
  );
  const toaster = useToast();
  const listRef = useRef<HTMLDivElement>(null);
  const returnFocusRef = useRef<HTMLElement | null>(null);
  const notify = (message: string) => void toaster.show({ message, durationMs: 8000 });
  const { setPage } = list;

  const [step, setStep] = useState<SheetStep | null>(null);
  // Records a Sheet was opened for, so it keeps its record when the list no longer holds it.
  const [opened, setOpened] = useState<IngredientResource[]>([]);
  const [drafts, setDrafts] = useState<StoredDraft[]>([]);
  const [counts, setCounts] = useState(initialCounts);
  const [pending, setPending] = useState<Record<string, boolean>>({});
  const saving = useRef(new Set<string>());

  // The newest record of every ingredient seen, to tell whether a change flipped its stock.
  const records = useRef(new Map<string, IngredientResource>());
  useLayoutEffect(() => {
    for (const item of [...opened, ...list.page.items]) records.current.set(item.id, item);
  }, [opened, list.page.items]);

  // Only the newest count read is used.
  const countRead = useRef(0);
  const reconcileCounts = useCallback(async () => {
    const read = ++countRead.current;
    const [ready, out] = await Promise.all([
      call<Total>("/api/v1/cocktails?limit=1"),
      call<Total>("/api/v1/ingredients?inStock=false&limit=1"),
    ]);
    if (read !== countRead.current) return;
    if (ready.ok && out.ok) {
      setCounts({
        makeableCocktailCount: ready.data.pagination.total,
        outOfStockIngredientCount: out.data.pagination.total,
      });
    }
  }, [call]);

  // Changed in place, so a row does not jump or vanish under the finger that just tapped it.
  const apply = useCallback(
    (id: string, change: Change) => {
      const before = records.current.get(id);
      if (before) {
        const after = change(before);
        records.current.set(id, after);
        if (before.inStock !== after.inStock) {
          setCounts((current) => ({
            ...current,
            outOfStockIngredientCount: current.outOfStockIngredientCount + (after.inStock ? -1 : 1),
          }));
        }
      }
      const changed = (items: IngredientResource[]) => items.map((item) => (item.id === id ? change(item) : item));
      setPage((page) => ({ ...page, items: changed(page.items) }));
      setOpened(changed);
    },
    [setPage],
  );

  /** Saves a switch at once. An `undo` is the inverse save, which offers no further Undo. */
  async function setStock(
    ingredientId: string,
    bottleId: string | null,
    name: string,
    next: boolean,
    undo = false,
  ) {
    const key = bottleId ?? ingredientId;
    if (saving.current.has(key)) return;
    saving.current.add(key);
    setPending((current) => ({ ...current, [key]: next }));
    toaster.dismiss();
    const result = await call<
      IngredientResource & { bottle: StockedBottleSummary; affectedMakeableCocktailCount: number }
    >(`/api/v1/${bottleId ? "bottles" : "ingredients"}/${key}/stock`, "PUT", { inStock: next });
    saving.current.delete(key);
    setPending((current) => Object.fromEntries(Object.entries(current).filter(([other]) => other !== key)));

    if (!result.ok) {
      const detail = isSignedOut(result) ? "Sign in again." : describe(result);
      toaster.show({ message: describeActionError(`${undo ? "undo" : "update"} ${name}`, detail), tone: "error" });
      // A lost response may still have saved.
      void reconcileCounts();
      return;
    }
    const { affectedMakeableCocktailCount: affected } = result.data;
    if (bottleId) {
      const { inStock, updatedAt } = result.data.bottle;
      apply(ingredientId, (current) => ({ ...changeBottle(bottleId, { inStock, updatedAt })(current), updatedAt }));
    } else {
      const { inStock, directInStock, updatedAt } = result.data;
      apply(ingredientId, (current) => ({ ...current, inStock, directInStock, updatedAt }));
    }
    setCounts((current) => ({
      ...current,
      makeableCocktailCount: current.makeableCocktailCount + (next ? affected : -affected),
    }));
    // The server's totals win: a retried save reports no drinks affected.
    void reconcileCounts();
    if (undo) return;
    toaster.show({
      message: stockMessage(name, next, affected),
      durationMs: 8000,
      action: { label: "Undo", onAction: () => setStock(ingredientId, bottleId, name, !next, true) },
    });
  }

  const open = (next: SheetStep, ingredient?: IngredientResource) => {
    returnFocusRef.current = null;
    if (ingredient) setOpened((current) => [...current.filter((one) => one.id !== ingredient.id), ingredient]);
    setStep(next);
  };

  // Read again whenever the Sheet or the list changes, since leaving a form leaves its draft behind.
  // eslint-disable-next-line react-hooks/set-state-in-effect -- stored drafts can only be read after hydration
  useEffect(() => setDrafts(storedInventoryDrafts()), [list.page.items, step]);
  // A save can answer after its form has closed, changing the draft without changing either.
  const refreshDrafts = useCallback(() => setDrafts(storedInventoryDrafts()), []);

  // A record held for the Sheet takes the list's newer copy, and keeps it after leaving again.
  // eslint-disable-next-line react-hooks/set-state-in-effect -- follows each list response
  useEffect(() => setOpened((current) => reconcileResumed(current, list.page.items)), [list.page.items]);

  // A reload reopens the form that was being typed in, where its record is at hand.
  useEffect(() => {
    const stored = storedInventoryDrafts().sort((a, b) => Number(b.id === "") - Number(a.id === ""));
    for (const draft of stored) {
      // eslint-disable-next-line react-hooks/set-state-in-effect -- stored drafts can only be read after hydration
      if (draft.kind === "new-ingredient") return open({ name: "new" });
      for (const ingredient of initial.items) {
        const found = draftStep(draft, ingredient);
        if (found) return open(found, ingredient);
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once, for the server-rendered page
  }, []);

  const record =
    step && step.name !== "new"
      ? (list.page.items.find((item) => item.id === step.id) ?? opened.find((item) => item.id === step.id))
      : undefined;
  const category = list.filters.category ?? "";
  const outOnly = list.filters.inStock === "false";
  const rows = { hydrated, pending };

  return (
    <Guarded expired={expired} forbidden={forbidden}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="tabular-nums text-ink-muted">{readyPhrase(counts.makeableCocktailCount)}</p>
        <Button variant="primary" disabled={!hydrated} onClick={() => open({ name: "new" })}>
          New ingredient
        </Button>
      </div>
      <DraftBanner
        drafts={drafts.filter((draft) => draft.key !== stepDraftKey(step))}
        call={call}
        onResume={open}
        onDiscard={(draft) => {
          clearDraft(draft.key);
          refreshDrafts();
        }}
      />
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
      <div className="flex items-center gap-2">
        <Chip
          selected={outOnly}
          className="shrink-0 tabular-nums"
          disabled={!hydrated}
          onClick={() => list.setFilter("inStock", outOnly ? "" : "false")}
        >
          Out ({counts.outOfStockIngredientCount})
        </Chip>
        <div
          role="group"
          aria-label="Category"
          data-scroll-strip
          // Padded so the clipping does not cut off a focus ring.
          className="flex min-w-0 gap-2 overflow-x-auto p-1"
        >
          {([["", "All"], ...SHELVES] as const).map(([value, label]) => (
            <Chip
              key={value}
              selected={category === value}
              className="shrink-0 whitespace-nowrap"
              disabled={!hydrated}
              onClick={() => list.setFilter("category", value)}
            >
              {label}
            </Chip>
          ))}
        </div>
      </div>
      {list.error && (
        <p role="alert" className={errorTextClass}>
          {list.error}
        </p>
      )}
      {list.page.items.length === 0 && <p className="text-ink-muted">No ingredients found.</p>}
      <div ref={listRef} tabIndex={-1} role="group" aria-label="Ingredients" className="space-y-4">
        {groupByShelf(list.page.items).map((shelf) => (
          <section key={shelf.category} className="space-y-1">
            <h2 className={textClass.heading}>{shelf.label}</h2>
            <ul aria-label={shelf.label} className={`divide-y divide-border-subtle ${surfaceCardClass} px-0! py-0!`}>
              {shelf.rows.map((ingredient) => (
                <StockRow
                  key={ingredient.id}
                  ingredient={ingredient}
                  {...rows}
                  onToggle={(parent, bottle, next) =>
                    // A lone bottle's switch is the ingredient's row, so it is named for the ingredient.
                    void setStock(
                      parent.id,
                      bottle?.id ?? null,
                      bottle && parent.bottleCount > 1 ? bottle.brandName : parent.name,
                      next,
                    )
                  }
                  onEdit={(one) => open({ name: "ingredient", id: one.id }, one)}
                  onEditBottle={(one, bottle) =>
                    open({ name: "bottle", id: one.id, bottleId: bottle.id, fromList: true }, one)
                  }
                />
              ))}
            </ul>
          </section>
        ))}
      </div>
      <Pager page={list.page} move={list.move} />
      {step && (step.name === "new" || record) && (
        <StockEditSheet
          step={step}
          ingredient={record}
          categories={categories}
          call={call}
          apply={apply}
          onStep={setStep}
          toast={notify}
          toastError={(message) => void toaster.show({ message, tone: "error" })}
          onSaveSettled={refreshDrafts}
          onCreated={() => {
            list.reload();
            void reconcileCounts();
          }}
          onDeleted={(id) => {
            returnFocusRef.current = listRef.current;
            setStep(null);
            setOpened((current) => current.filter((one) => one.id !== id));
            records.current.delete(id);
            setPage((page) => ({ ...page, items: page.items.filter((one) => one.id !== id) }));
            list.reload();
            void reconcileCounts();
          }}
          onBottlesChanged={() => void reconcileCounts()}
          returnFocusRef={returnFocusRef}
          fallbackFocusRef={listRef}
        />
      )}
    </Guarded>
  );
}
