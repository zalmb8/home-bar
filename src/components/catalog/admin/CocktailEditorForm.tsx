"use client";

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";

import { buttonDanger, buttonPrimary, buttonSecondary, cardClass, errorClass, inputClass } from "@/components/access/ui";
import type { CocktailDetail, IngredientResource } from "@/modules/catalog/read-service";

import { describe, type FieldIssue } from "./api";
import { clearDraft, draftKeys, draftWipes, readDraft, writeDraft } from "./draft-storage";
import { IngredientPicker } from "./IngredientPicker";
import { Field, isSignedOut, RestoredBanner, useDraft, type Call } from "./shared";

// The server's list (UNMEASURED_UNITS); importing it would pull the database schema into the bundle.
const UNMEASURED = ["top", "rinse", "to taste", "garnish"];
const isUnmeasured = (unit: string) => UNMEASURED.includes(unit.trim().toLowerCase());

interface Row {
  /** Stable React key only; never sent. */
  key: string;
  ingredientId: string;
  ingredientName: string;
  pinnedBottleId: string | null;
  quantity: string;
  unit: string;
  preparationNote: string;
  isRequired: boolean;
}

interface Form {
  name: string;
  description: string;
  preparationSteps: string[];
  preparationNotes: string;
  attribution: string;
  baseSpirit: string;
  flavorProfiles: string[];
  tags: string[];
  recipeItems: Row[];
  /** Typed into a chip field but not yet added; kept so the draft holds it. */
  pendingFlavor: string;
  pendingTag: string;
}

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
    })) ?? [newRow("first")],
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

function MoveButtons<T>({
  label,
  list,
  index,
  onChange,
}: {
  label: string;
  list: T[];
  index: number;
  onChange: (next: T[]) => void;
}) {
  return (
    <div className="flex flex-wrap gap-2">
      <button
        type="button"
        aria-label={`Move ${label} up`}
        className={buttonSecondary}
        disabled={index === 0}
        onClick={() => onChange(moved(list, index, -1))}
      >
        ↑
      </button>
      <button
        type="button"
        aria-label={`Move ${label} down`}
        className={buttonSecondary}
        disabled={index === list.length - 1}
        onClick={() => onChange(moved(list, index, 1))}
      >
        ↓
      </button>
      <button
        type="button"
        aria-label={`Remove ${label}`}
        className={buttonDanger}
        disabled={list.length === 1}
        onClick={() => onChange(list.filter((_, other) => other !== index))}
      >
        Remove
      </button>
    </div>
  );
}

function Chips({
  label,
  max,
  values,
  pending,
  setPending,
  onChange,
}: {
  label: string;
  max: number;
  values: string[];
  pending: string;
  setPending: (text: string) => void;
  onChange: (values: string[]) => void;
}) {
  const add = () => {
    const value = pending.trim().toLowerCase();
    if (!value || values.length >= max) return;
    if (!values.includes(value)) onChange([...values, value]);
    setPending("");
  };
  return (
    <div className="space-y-2">
      <div className="flex items-end gap-2">
        <div className="min-w-0 flex-1">
          <Field label={`${label} (up to ${max})`}>
            <input
              className={inputClass}
              maxLength={40}
              value={pending}
              disabled={values.length >= max}
              onChange={(event) => setPending(event.target.value)}
              onKeyDown={(event) => {
                if (event.key !== "Enter") return;
                event.preventDefault();
                add();
              }}
            />
          </Field>
        </div>
        <button type="button" aria-label={`Add to ${label}`} className={buttonSecondary} onClick={add}>
          Add
        </button>
      </div>
      {values.length > 0 && (
        <ul className="flex flex-wrap gap-2">
          {values.map((value) => (
            <li key={value}>
              <button
                type="button"
                aria-label={`Remove ${value}`}
                className={`${buttonSecondary} max-w-full break-all`}
                onClick={() => onChange(values.filter((other) => other !== value))}
              >
                {value} ✕
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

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
  const draft = useDraft<Form>(draftKey, formOf(detail), detail?.updatedAt);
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
  const [picking, setPicking] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [issues, setIssues] = useState<FieldIssue[]>([]);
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
  const setRow = (index: number, patch: Partial<Row>) =>
    setRows(form.recipeItems.map((row, other) => (other === index ? { ...row, ...patch } : row)));
  const issueFor = (field: string) =>
    issues.find((issue) => issue.field === field || issue.field.startsWith(`${field}[`))?.message;

  function localIssues(): FieldIssue[] {
    const missing: FieldIssue[] = [];
    if (!form.name.trim()) missing.push({ field: "name", message: "Enter a name" });
    if (!form.preparationSteps.some((step) => step.trim())) {
      missing.push({ field: "preparationSteps", message: "Add at least one step" });
    }
    const rows = form.recipeItems.flatMap((row, index) => {
      const found: FieldIssue[] = [];
      if (!row.ingredientId) found.push({ field: `recipeItems[${index}].ingredientId`, message: "Choose an ingredient" });
      if (row.quantity.trim() === "" ? !isUnmeasured(row.unit) : !(Number(row.quantity) > 0)) {
        found.push({
          field: `recipeItems[${index}].quantity`,
          message: `Enter a quantity above 0 (blank only for ${UNMEASURED.join(", ")})`,
        });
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
    setIssues(local);
    if (local.length > 0) return setError("Fix the highlighted fields.");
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
      setIssues(result.details.fields ?? []);
      return setError(isSignedOut(result) ? "Not saved. Your draft is kept." : describe(result));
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

  const text = (name: "name" | "description" | "preparationNotes" | "attribution" | "baseSpirit") => ({
    className: inputClass,
    value: form[name],
    onChange: (event: { target: { value: string } }) => draft.set({ [name]: event.target.value }),
  });

  return (
    <form
      aria-label={detail ? "Edit cocktail" : "New cocktail"}
      noValidate
      className="space-y-4"
      onSubmit={(event) => {
        event.preventDefault();
        void save();
      }}
    >
      <h2 className="break-words text-xl font-semibold">{detail ? `Edit ${detail.name}` : "New cocktail"}</h2>
      <RestoredBanner
        restored={draft.restored && !busy}
        savedAt={draft.savedAt}
        stale={draft.stale}
        onDiscard={() => {
          draft.discard();
          setIssues([]);
          setError(null);
        }}
      />
      {saved && (
        <p role="status" className="text-sm text-emerald-300">
          Cocktail saved.{keptEdits && " Changes made while saving are not saved yet."}
        </p>
      )}
      <div className={cardClass}>
        <Field label="Name" error={issueFor("name")}>
          <input maxLength={120} {...text("name")} />
        </Field>
        <Field label="Description" error={issueFor("description")}>
          <textarea rows={2} maxLength={500} {...text("description")} />
        </Field>
        <Field label="Base spirit" error={issueFor("baseSpirit")}>
          <input maxLength={50} {...text("baseSpirit")} />
        </Field>
        <Chips
          label="Flavor profiles"
          max={10}
          values={form.flavorProfiles}
          pending={pendingFlavor}
          setPending={(pendingFlavor) => draft.set({ pendingFlavor })}
          onChange={(flavorProfiles) => draft.set({ flavorProfiles })}
        />
        {issueFor("flavorProfiles") && <p className={errorClass}>{issueFor("flavorProfiles")}</p>}
        <Chips
          label="Tags"
          max={15}
          values={form.tags}
          pending={pendingTag}
          setPending={(pendingTag) => draft.set({ pendingTag })}
          onChange={(tags) => draft.set({ tags })}
        />
        {issueFor("tags") && <p className={errorClass}>{issueFor("tags")}</p>}
      </div>

      <fieldset className="min-w-0 space-y-3">
        <legend className="mb-2 text-lg font-semibold">Ingredients</legend>
        {issues.some((issue) => issue.field === "recipeItems") && <p className={errorClass}>{issueFor("recipeItems")}</p>}
        {form.recipeItems.map((row, index) => {
          const ingredient = ingredients[row.ingredientId];
          const bottles = ingredient?.bottles ?? [];
          const at = `recipeItems[${index}]`;
          const label = `ingredient ${index + 1}`;
          return (
            <div key={row.key} role="group" aria-label={`Ingredient ${index + 1}`} className={cardClass}>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="min-w-0 break-words font-medium">
                  {ingredient?.name ?? row.ingredientName ?? ""}
                  {!row.ingredientId && <span className="text-neutral-400">No ingredient chosen</span>}
                </p>
                <button
                  type="button"
                  className={buttonSecondary}
                  aria-expanded={picking === row.key}
                  onClick={() => setPicking(picking === row.key ? null : row.key)}
                >
                  {picking === row.key ? "Close search" : row.ingredientId ? "Change ingredient" : "Choose ingredient"}
                </button>
              </div>
              {issueFor(`${at}.ingredientId`) && <p className={errorClass}>{issueFor(`${at}.ingredientId`)}</p>}
              {picking === row.key && (
                <IngredientPicker
                  call={call}
                  onPick={(picked) => {
                    requested.current.add(picked.id);
                    setIngredients((known) => ({ ...known, [picked.id]: picked }));
                    clearUnloaded(picked.id);
                    setPicking(null);
                    if (picked.id !== row.ingredientId) {
                      // A pin belongs to one ingredient, so it never survives a change.
                      setRow(index, { ingredientId: picked.id, ingredientName: picked.name, pinnedBottleId: null });
                    }
                  }}
                />
              )}
              <Field label="Specific bottle" error={issueFor(`${at}.pinnedBottleId`)}>
                <select
                  className={inputClass}
                  disabled={bottles.length === 0 && !row.pinnedBottleId}
                  value={row.pinnedBottleId ?? ""}
                  onChange={(event) => setRow(index, { pinnedBottleId: event.target.value || null })}
                >
                  <option value="">Any in-stock bottle (generic)</option>
                  {row.pinnedBottleId && !bottles.some((bottle) => bottle.id === row.pinnedBottleId) && (
                    <option value={row.pinnedBottleId}>
                      {ingredient
                        ? "Bottle no longer available"
                        : unloaded[row.ingredientId]
                          ? "Specific bottle (not loaded)"
                          : "Loading bottle…"}
                    </option>
                  )}
                  {bottles.map((bottle) => (
                    <option key={bottle.id} value={bottle.id}>
                      {bottle.brandName}
                    </option>
                  ))}
                </select>
              </Field>
              {!ingredient && unloaded[row.ingredientId] && (
                <div role="alert" className="flex flex-wrap items-center gap-2">
                  <p className={`${errorClass} min-w-0 break-words`}>Could not load bottles. {unloaded[row.ingredientId]}</p>
                  <button
                    type="button"
                    className={buttonSecondary}
                    onClick={() => {
                      clearUnloaded(row.ingredientId);
                      void loadIngredient(row.ingredientId);
                    }}
                  >
                    Retry
                  </button>
                </div>
              )}
              <div className="grid grid-cols-2 gap-2">
                <Field label="Quantity">
                  <input
                    type="number"
                    inputMode="decimal"
                    step="any"
                    min="0"
                    className={inputClass}
                    value={row.quantity}
                    onChange={(event) => setRow(index, { quantity: event.target.value })}
                  />
                </Field>
                <Field label="Unit" error={issueFor(`${at}.unit`)}>
                  <input
                    maxLength={32}
                    className={inputClass}
                    value={row.unit}
                    onChange={(event) => setRow(index, { unit: event.target.value })}
                  />
                </Field>
              </div>
              {issueFor(`${at}.quantity`) && <p className={errorClass}>{issueFor(`${at}.quantity`)}</p>}
              <p className="text-xs text-neutral-400">
                Quantity may be blank only when the unit is {UNMEASURED.map((unit) => `“${unit}”`).join(", ")}.
              </p>
              <Field label="Preparation note" error={issueFor(`${at}.preparationNote`)}>
                <input
                  maxLength={150}
                  className={inputClass}
                  value={row.preparationNote}
                  onChange={(event) => setRow(index, { preparationNote: event.target.value })}
                />
              </Field>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <button
                  type="button"
                  aria-pressed={row.isRequired}
                  className={buttonSecondary}
                  onClick={() => setRow(index, { isRequired: !row.isRequired })}
                >
                  {row.isRequired ? "Required" : "Optional"}
                </button>
                <MoveButtons label={label} list={form.recipeItems} index={index} onChange={setRows} />
              </div>
            </div>
          );
        })}
        <button
          type="button"
          className={buttonSecondary}
          disabled={form.recipeItems.length >= 50}
          onClick={() => setRows([...form.recipeItems, newRow(uniqueKey())])}
        >
          Add ingredient
        </button>
      </fieldset>

      <fieldset className="min-w-0 space-y-3">
        <legend className="mb-2 text-lg font-semibold">Preparation</legend>
        {issueFor("preparationSteps") && <p className={errorClass}>{issueFor("preparationSteps")}</p>}
        {form.preparationSteps.map((step, index) => (
          <div key={index} className="space-y-2">
            <Field label={`Step ${index + 1}`}>
              <textarea
                rows={2}
                maxLength={500}
                className={inputClass}
                value={step}
                onChange={(event) =>
                  draft.set({
                    preparationSteps: form.preparationSteps.map((old, other) =>
                      other === index ? event.target.value : old,
                    ),
                  })
                }
              />
            </Field>
            <MoveButtons
              label={`step ${index + 1}`}
              list={form.preparationSteps}
              index={index}
              onChange={(preparationSteps) => draft.set({ preparationSteps })}
            />
          </div>
        ))}
        <button
          type="button"
          className={buttonSecondary}
          disabled={form.preparationSteps.length >= 30}
          onClick={() => draft.set({ preparationSteps: [...form.preparationSteps, ""] })}
        >
          Add step
        </button>
        <Field label="Preparation notes" error={issueFor("preparationNotes")}>
          <textarea rows={2} maxLength={1000} {...text("preparationNotes")} />
        </Field>
        <Field label="Attribution" error={issueFor("attribution")}>
          <input maxLength={200} {...text("attribution")} />
        </Field>
      </fieldset>

      {error && (
        <p role="alert" className={errorClass}>
          {error}
        </p>
      )}
      <button type="submit" className={`${buttonPrimary} w-full md:w-auto`} disabled={busy}>
        {busy ? "Saving…" : "Save cocktail"}
      </button>
    </form>
  );
}
