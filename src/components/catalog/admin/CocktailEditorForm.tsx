"use client";

import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";

import {
  Badge,
  Button,
  ChevronDownIcon,
  ChevronUpIcon,
  errorTextClass,
  surfaceCardClass,
  textClass,
  TrashIcon,
} from "@/components/ui";
import type { CocktailDetail, IngredientResource } from "@/modules/catalog/read-service";

import { describe, type FieldIssue } from "./api";
import { clearDraft, draftKeys, draftWipes, readDraft, writeDraft } from "./draft-storage";
import { RecipeDetails } from "./RecipeDetails";
import {
  amountLabel,
  DETAILS_FIELDS,
  isUnmeasured,
  shownIssues,
  storeIssue,
  UNMEASURED,
  type Form,
  type Row,
  type StoredIssue,
} from "./recipe-helpers";
import { fieldClass, RecipeField } from "./RecipeField";
import { RecipeIngredientSheet } from "./RecipeIngredientSheet";
import { RecipeSaveBar } from "./RecipeSaveBar";
import { isSignedOut, RestoredBanner, useDraft, type Call } from "./shared";

const listCard = surfaceCardClass.replace(" p-4", " px-2 py-1");

const newRow = (key: string): Row => ({
  key,
  ingredientId: "",
  ingredientName: "",
  pinnedBottleId: null,
  quantity: "",
  unit: "oz",
  preparationNote: "",
  isRequired: true,
});

const uniqueKey = () => `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;

function formOf(detail: CocktailDetail | null): Form {
  return {
    name: detail?.name ?? "",
    description: detail?.description ?? "",
    preparationSteps: detail?.preparationSteps ?? [""],
    preparationNotes: detail?.preparationNotes ?? "",
    attribution: detail?.attribution ?? "",
    baseSpirit: detail?.baseSpirit ?? "",
    flavorProfiles: detail?.flavorProfiles ?? [],
    tags: detail?.tags ?? [],
    recipeItems: detail?.recipeItems.map((item) => ({
      key: item.id,
      ingredientId: item.ingredient.id,
      ingredientName: item.ingredient.name,
      pinnedBottleId: item.pinnedBottle?.id ?? null,
      quantity: item.quantity === null ? "" : String(item.quantity),
      unit: item.unit,
      preparationNote: item.preparationNote ?? "",
      isRequired: item.isRequired,
    })) ?? [],
    pendingFlavor: "",
    pendingTag: "",
  };
}

const CHIP_FIELDS = [
  ["flavorProfiles", "pendingFlavor"],
  ["tags", "pendingTag"],
] as const;

/** After a save: fields left alone since it was sent take the server's value, edited ones are kept. */
function keepEdits(current: Form, submitted: Form, saved: Form): Form {
  const merged = Object.entries(current).map(([name, value]) => {
    const field = name as keyof Form;
    return [field, value === submitted[field] ? saved[field] : value];
  });
  const kept = Object.fromEntries(merged) as Form;
  // Pending text was sent as a chip. If its list was edited meanwhile, the kept list has to take it,
  // or the next save would delete it.
  for (const [list, pending] of CHIP_FIELDS) {
    const sent = submitted[pending].trim().toLowerCase();
    if (!sent || current[pending] !== submitted[pending] || current[list] === submitted[list]) continue;
    if (!kept[list].includes(sent)) kept[list] = [...kept[list], sent];
  }
  return kept;
}

function moved<T>(list: T[], index: number, direction: 1 | -1): T[] {
  const next = [...list];
  [next[index], next[index + direction]] = [next[index + direction]!, next[index]!];
  return next;
}

const DETAILS_EDITS = [...DETAILS_FIELDS, "pendingFlavor", "pendingTag"] as const;

/** Row keys are not sent, so two forms that differ only in them are the same Cocktail. */
const comparable = (form: Form) => JSON.stringify(form, (name, value) => (name === "key" ? undefined : value));

export function CocktailEditorForm({
  detail,
  saved,
  call,
  onSaved,
}: {
  detail: CocktailDetail | null;
  saved: boolean;
  call: Call;
  /** `keepForm`: newer edits are in the form, so it must not be remounted. */
  onSaved: (detail: CocktailDetail, keepForm: boolean) => void;
}) {
  const draftKey = detail ? draftKeys.cocktail(detail.id) : draftKeys.newCocktail;
  const [busy, setBusy] = useState(false);
  const baseline = formOf(detail);
  const draft = useDraft<Form>(draftKey, baseline, detail?.updatedAt, busy);
  const form = draft.value;
  const { pendingFlavor, pendingTag } = form;
  const latest = useRef(form);
  useLayoutEffect(() => {
    latest.current = form;
  });
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const [keptEdits, setKeptEdits] = useState(false);
  const [unloaded, setUnloaded] = useState<Record<string, string>>({});
  const [ingredients, setIngredients] = useState<Record<string, IngredientResource>>({});
  /** The row whose Sheet is open, or the blank one being added. */
  const [sheet, setSheet] = useState<{ key: string; add: boolean } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [stored, setStored] = useState<StoredIssue[]>([]);
  const [detailsOpen, setDetailsOpen] = useState(
    () => draft.restored && DETAILS_EDITS.some((field) => JSON.stringify(form[field]) !== JSON.stringify(baseline[field])),
  );
  const [jump, setJump] = useState<{ target: string } | null>(null);
  const prefix = useId();
  const formId = `${prefix}form`;
  const idFor = useCallback((target: string) => `${prefix}${target}`, [prefix]);
  const addButton = useRef<HTMLButtonElement>(null);
  const requested = useRef(new Set<string>());

  const clearUnloaded = (ingredientId: string) =>
    setUnloaded((failed) => Object.fromEntries(Object.entries(failed).filter(([id]) => id !== ingredientId)));

  const loadIngredient = useCallback(
    async (ingredientId: string) => {
      const result = await call<IngredientResource>(`/api/v1/ingredients/${ingredientId}`);
      if (result.ok) setIngredients((known) => ({ ...known, [ingredientId]: result.data }));
      else setUnloaded((failed) => ({ ...failed, [ingredientId]: describe(result) }));
    },
    [call],
  );

  // Every selected ingredient is read by id, so its bottles are known whatever page it lives on.
  useEffect(() => {
    for (const { ingredientId } of form.recipeItems) {
      if (!ingredientId || requested.current.has(ingredientId)) continue;
      requested.current.add(ingredientId);
      void loadIngredient(ingredientId);
    }
  }, [loadIngredient, form.recipeItems]);

  const setRows = (recipeItems: Row[]) => draft.set({ recipeItems });
  const issues = shownIssues(form, stored);
  const errorFor = (target: string, sub?: string) => {
    const found = issues.filter((issue) => issue.target === target && (sub === undefined || issue.sub === sub));
    return found.length ? found.map((issue) => issue.message).join(". ") : undefined;
  };

  // The target may only just have been rendered, so this waits for the commit.
  useEffect(() => {
    if (!jump) return;
    const control = document.getElementById(idFor(jump.target));
    if (!control) return;
    const still = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    control.scrollIntoView({ block: "center", behavior: still ? "auto" : "smooth" });
    control.focus({ preventScroll: true });
  }, [jump, idFor]);

  const jumpTo = (target: string) => {
    if ((DETAILS_FIELDS as readonly string[]).includes(target)) setDetailsOpen(true);
    setJump({ target });
  };

  /** Highlights what can be shown and goes to the first of it. False if none of it has a control. */
  function flag(of: Form, found: FieldIssue[]) {
    const next = found.flatMap((issue) => storeIssue(of, issue) ?? []);
    setStored(next);
    const shown = shownIssues(of, next);
    if (shown.some((issue) => (DETAILS_FIELDS as readonly string[]).includes(issue.target))) setDetailsOpen(true);
    if (shown[0]) setJump({ target: shown[0].target });
    return shown.length === next.length && next.length === found.length && next.length > 0;
  }

  function localIssues(): FieldIssue[] {
    const missing: FieldIssue[] = [];
    if (!form.name.trim()) missing.push({ field: "name", message: "Enter a name" });
    if (!form.preparationSteps.some((step) => step.trim())) {
      missing.push({ field: "preparationSteps", message: "Add at least one step" });
    }
    if (form.recipeItems.length === 0) missing.push({ field: "recipeItems", message: "Add at least one ingredient" });
    const rows = form.recipeItems.flatMap((row, index) => {
      const found: FieldIssue[] = [];
      if (!row.ingredientId) found.push({ field: `recipeItems[${index}].ingredientId`, message: "Choose an ingredient" });
      if (row.quantity.trim() === "" ? !isUnmeasured(row.unit) : !(Number(row.quantity) > 0)) {
        found.push({
          field: `recipeItems[${index}].quantity`,
          message: `Enter a quantity above 0 (blank only for ${UNMEASURED.join(", ")})`,
        });
      } else if (row.quantity.trim() !== "" && Number(Number(row.quantity).toFixed(3)) !== Number(row.quantity)) {
        found.push({ field: `recipeItems[${index}].quantity`, message: "Use at most 3 decimal places" });
      }
      if (!row.unit.trim()) found.push({ field: `recipeItems[${index}].unit`, message: "Enter a unit" });
      return found;
    });
    return [...missing, ...rows];
  }

  async function save() {
    const submitted = form;
    setError(null);
    setKeptEdits(false);
    const local = localIssues();
    flag(submitted, local);
    if (local.length > 0) return;
    setBusy(true);
    const wipes = draftWipes();
    const withPending = (values: string[], pending: string) =>
      pending.trim() ? [...values, pending.trim()] : values;
    const body = {
      name: form.name,
      description: form.description,
      preparationSteps: form.preparationSteps.filter((step) => step.trim() !== ""),
      preparationNotes: form.preparationNotes,
      attribution: form.attribution,
      baseSpirit: form.baseSpirit,
      flavorProfiles: withPending(form.flavorProfiles, pendingFlavor),
      tags: withPending(form.tags, pendingTag),
      recipeItems: form.recipeItems.map((row, displayOrder) => ({
        ingredientId: row.ingredientId,
        pinnedBottleId: row.pinnedBottleId,
        quantity: row.quantity.trim() === "" ? null : Number(row.quantity),
        unit: row.unit,
        preparationNote: row.preparationNote,
        isRequired: row.isRequired,
        displayOrder,
      })),
    };
    const result = detail
      ? await call<CocktailDetail>(`/api/v1/cocktails/${detail.id}`, "PUT", body)
      : await call<CocktailDetail>("/api/v1/cocktails", "POST", body);
    setBusy(false);
    if (!result.ok) {
      // With no readable response (status 0 or 2xx) the server may have saved, so only a rejection drops the revert.
      if (!mounted.current && result.status >= 400) draft.dropReverted(latest.current);
      // Compared with what was sent, so a field edited while saving is not flagged.
      const shown = flag(submitted, result.details.fields ?? []);
      if (isSignedOut(result)) return setError("Not saved. Your draft is kept.");
      return setError(shown ? null : describe(result));
    }
    // Once off screen, only touch storage that still holds what this form last did: a remounted editor may
    // have newer typing there, and a discard or sign-out may have emptied it.
    const owns = mounted.current || JSON.stringify(readDraft(draftKey)) === JSON.stringify(latest.current);
    if (owns) clearDraft(draftKey);
    // Text typed while the save was in flight stays, as an unsaved draft of the saved Cocktail.
    const server = formOf(result.data);
    const merged = keepEdits(latest.current, submitted, server);
    // Not if every draft was wiped meanwhile (sign-out, role loss): nothing may be written back.
    const unsaved =
      owns &&
      wipes === draftWipes() &&
      JSON.stringify(latest.current) !== JSON.stringify(submitted) &&
      JSON.stringify(merged) !== JSON.stringify(server);
    let keepForm = false;
    if (unsaved && mounted.current) {
      draft.rebase(server, result.data.updatedAt);
      draft.setValue((current) => keepEdits(current, submitted, server));
      setKeptEdits(true);
      keepForm = true;
    } else if (unsaved) {
      const savedKey = draftKeys.cocktail(result.data.id);
      // A new Cocktail may have been opened and edited before this answer: that draft is newer.
      if (detail || readDraft(savedKey) === null) writeDraft(savedKey, merged, result.data.updatedAt);
    }
    onSaved(result.data, keepForm);
  }

  const dirty = comparable(form) !== comparable(baseline);
  const status =
    saved && keptEdits && dirty
      ? "Cocktail saved. Changes made while saving are not saved yet."
      : dirty
        ? "Unsaved changes"
        : saved
          ? "Cocktail saved."
          : detail
            ? "Saved"
            : "Not saved yet";

  const sheetIndex = form.recipeItems.findIndex((row) => row.key === sheet?.key);
  const sheetRow = sheet && !sheet.add ? (form.recipeItems[sheetIndex] ?? null) : null;

  return (
    // No box of its own, so the Save bar can stick across the whole editor, photos included.
    <div className="contents">
      <RestoredBanner
        restored={draft.restored && !busy}
        savedAt={draft.savedAt}
        stale={draft.stale}
        onDiscard={() => {
          draft.discard();
          setStored([]);
          setError(null);
        }}
      />
      <form
        id={formId}
        aria-label={detail ? "Edit cocktail" : "New cocktail"}
        noValidate
        className="space-y-4"
        onSubmit={(event) => {
          event.preventDefault();
          void save();
        }}
      >
        <div className="space-y-3">
          <RecipeField id={idFor("name")} label="Name" error={errorFor("name")}>
            {(control) => (
              <input
                {...control}
                maxLength={120}
                value={form.name}
                onChange={(event) => draft.set({ name: event.target.value })}
              />
            )}
          </RecipeField>
          <RecipeField id={idFor("description")} label="Description" error={errorFor("description")}>
            {(control) => (
              <textarea
                {...control}
                rows={2}
                maxLength={500}
                value={form.description}
                onChange={(event) => draft.set({ description: event.target.value })}
              />
            )}
          </RecipeField>
        </div>

        <section aria-label="Ingredients" className="space-y-2">
          <h3 className={textClass.heading}>Ingredients</h3>
          {errorFor("recipeItems") && (
            <p id={idFor("recipeItems-error")} className={errorTextClass}>
              {errorFor("recipeItems")}
            </p>
          )}
          {form.recipeItems.length > 0 && (
            <ul className={`divide-y divide-border-subtle ${listCard}`}>
              {form.recipeItems.map((row, index) => {
                const target = `recipeItems[${index}]`;
                const ingredient = ingredients[row.ingredientId];
                const bottle = ingredient?.bottles?.find((other) => other.id === row.pinnedBottleId);
                const pin = !row.pinnedBottleId
                  ? ""
                  : (bottle?.brandName ??
                    (ingredient
                      ? "Bottle no longer available"
                      : unloaded[row.ingredientId]
                        ? "Specific bottle (not loaded)"
                        : "Loading bottle…"));
                const subtitle = [row.preparationNote.trim(), pin].filter(Boolean).join(" · ");
                const problem = errorFor(target);
                return (
                  <li key={row.key} className="py-1">
                    <div role="group" aria-label={`Ingredient ${index + 1}`}>
                      <button
                        type="button"
                        id={idFor(target)}
                        aria-haspopup="dialog"
                        data-invalid={problem ? true : undefined}
                        aria-describedby={problem ? idFor(`${target}-error`) : undefined}
                        onClick={() => setSheet({ key: row.key, add: false })}
                        className={`flex min-h-[44px] w-full items-center gap-3 rounded-lg border px-2 py-1 text-left hover:bg-surface-raised focus-visible:outline-2 focus-visible:outline-accent ${
                          problem ? "border-danger-border bg-danger/12" : "border-transparent"
                        }`}
                      >
                        {row.ingredientId ? (
                          <>
                            <span className="w-16 shrink-0 font-bold tabular-nums wrap-anywhere">
                              {amountLabel(row.quantity, row.unit)}
                            </span>
                            <span className="min-w-0 flex-1">
                              <span className="block wrap-anywhere">{ingredient?.name ?? row.ingredientName}</span>
                              {(subtitle || !row.isRequired) && (
                                <span className="flex flex-wrap items-center gap-2 text-sm text-ink-muted">
                                  {subtitle && <span className="min-w-0 wrap-anywhere">{subtitle}</span>}
                                  {!row.isRequired && <Badge>Optional</Badge>}
                                </span>
                              )}
                            </span>
                          </>
                        ) : (
                          <span className="min-w-0 flex-1 text-ink-muted">Choose ingredient</span>
                        )}
                        <span aria-hidden="true" className="shrink-0 text-ink-muted">
                          ···
                        </span>
                      </button>
                      {problem && (
                        <p id={idFor(`${target}-error`)} className={`px-2 ${errorTextClass}`}>
                          {problem}
                        </p>
                      )}
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
          <Button
            ref={addButton}
            id={idFor("recipeItems")}
            aria-describedby={errorFor("recipeItems") ? idFor("recipeItems-error") : undefined}
            className={errorFor("recipeItems") ? "w-full border-danger-border!" : "w-full"}
            disabled={busy || form.recipeItems.length >= 50}
            onClick={() => setSheet({ key: uniqueKey(), add: true })}
          >
            + Add ingredient
          </Button>
        </section>

        <section aria-label="Preparation" className="space-y-2">
          <h3 className={textClass.heading}>Preparation</h3>
          {form.preparationSteps.map((step, index) => {
            const problem =
              errorFor(`preparationSteps[${index}]`) ?? (index === 0 ? errorFor("preparationSteps") : undefined);
            const id =
              index === 0 && errorFor("preparationSteps") ? "preparationSteps" : `preparationSteps[${index}]`;
            return (
              <div key={index} className="space-y-1">
                <div className="flex items-center justify-between gap-2">
                  <span aria-hidden="true" className="text-sm text-ink-muted tabular-nums">
                    Step {index + 1}
                  </span>
                  <div className="flex gap-1">
                    <Button
                      variant="ghost"
                      aria-label={`Move step ${index + 1} up`}
                      disabled={index === 0}
                      onClick={() => draft.set({ preparationSteps: moved(form.preparationSteps, index, -1) })}
                    >
                      <ChevronUpIcon />
                    </Button>
                    <Button
                      variant="ghost"
                      aria-label={`Move step ${index + 1} down`}
                      disabled={index === form.preparationSteps.length - 1}
                      onClick={() => draft.set({ preparationSteps: moved(form.preparationSteps, index, 1) })}
                    >
                      <ChevronDownIcon />
                    </Button>
                    <Button
                      variant="ghost"
                      aria-label={`Remove step ${index + 1}`}
                      disabled={form.preparationSteps.length === 1}
                      onClick={() =>
                        draft.set({ preparationSteps: form.preparationSteps.filter((_, other) => other !== index) })
                      }
                    >
                      <TrashIcon />
                    </Button>
                  </div>
                </div>
                <textarea
                  id={idFor(id)}
                  aria-label={`Step ${index + 1}`}
                  aria-invalid={problem ? true : undefined}
                  aria-describedby={problem ? idFor(`step-${index}-error`) : undefined}
                  rows={2}
                  maxLength={500}
                  className={fieldClass(!!problem)}
                  value={step}
                  onChange={(event) =>
                    draft.set({
                      preparationSteps: form.preparationSteps.map((old, other) =>
                        other === index ? event.target.value : old,
                      ),
                    })
                  }
                />
                {problem && (
                  <p id={idFor(`step-${index}-error`)} className={errorTextClass}>
                    {problem}
                  </p>
                )}
              </div>
            );
          })}
          <Button
            className="w-full"
            disabled={form.preparationSteps.length >= 30}
            onClick={() => draft.set({ preparationSteps: [...form.preparationSteps, ""] })}
          >
            + Add step
          </Button>
        </section>

        <RecipeDetails
          form={form}
          set={draft.set}
          open={detailsOpen}
          onToggle={() => setDetailsOpen(!detailsOpen)}
          idFor={idFor}
          errorFor={errorFor}
        />
      </form>

      <RecipeSaveBar formId={formId} status={status} error={error} issues={issues} busy={busy} onJump={jumpTo} />

      {/* Outside the form, so nothing typed in the Sheet can submit the Cocktail. */}
      {sheet && (sheet.add || sheetRow) && (
        <RecipeIngredientSheet
          key={sheet.key}
          call={call}
          row={sheetRow}
          index={sheetIndex}
          count={form.recipeItems.length}
          blank={newRow(sheet.key)}
          known={ingredients}
          ingredient={sheetRow ? ingredients[sheetRow.ingredientId] : undefined}
          loadError={sheetRow ? unloaded[sheetRow.ingredientId] : undefined}
          errorFor={(sub) => (sheetRow ? errorFor(`recipeItems[${sheetIndex}]`, sub) : undefined)}
          onLoaded={(picked) => {
            requested.current.add(picked.id);
            setIngredients((known) => ({ ...known, [picked.id]: picked }));
            clearUnloaded(picked.id);
          }}
          onRetry={(ingredientId) => {
            clearUnloaded(ingredientId);
            void loadIngredient(ingredientId);
          }}
          onChange={(patch) =>
            setRows(form.recipeItems.map((row) => (row.key === sheet.key ? { ...row, ...patch } : row)))
          }
          onAdd={(row) => setRows([...form.recipeItems, row])}
          onMove={(direction) => setRows(moved(form.recipeItems, sheetIndex, direction))}
          onRemove={() => {
            setRows(form.recipeItems.filter((row) => row.key !== sheet.key));
            setSheet(null);
          }}
          onClose={() => setSheet(null)}
          fallbackFocusRef={addButton}
        />
      )}
    </div>
  );
}
