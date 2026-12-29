"use client";

// One Sheet for a recipe item: search, create a missing ingredient, then its amount and details.
import { useRef, useState } from "react";

import {
  Button,
  Chip,
  ChevronDownIcon,
  ChevronUpIcon,
  errorTextClass,
  type FocusRef,
  Sheet,
  Switch,
  TrashIcon,
} from "@/components/ui";
import type { IngredientResource } from "@/modules/catalog/read-service";

import { describe } from "./api";
import { IngredientPicker } from "./IngredientPicker";
import { isUnmeasured, UNIT_CHOICES, type Row } from "./recipe-helpers";
import { RecipeField, useStepFocus } from "./RecipeField";
import { isSignedOut, type Call } from "./shared";

// The server's list (INGREDIENT_CATEGORIES), repeated for the same reason as UNMEASURED.
const CATEGORIES = [
  "spirit",
  "liqueur",
  "fortified_wine",
  "mixer",
  "juice",
  "syrup",
  "bitters",
  "garnish",
  "other",
];
const categoryLabel = (category: string) => category.replaceAll("_", " ");

function CreateStep({
  call,
  initialName,
  onBusy,
  busy,
  onCreated,
}: {
  call: Call;
  initialName: string;
  busy: boolean;
  onBusy: (busy: boolean) => void;
  onCreated: (ingredient: IngredientResource) => void;
}) {
  const [name, setName] = useState(initialName);
  const [category, setCategory] = useState("spirit");
  const [inStock, setInStock] = useState(true);
  const [error, setError] = useState<{ name?: string; other?: string }>({});
  const first = useStepFocus<HTMLInputElement>();

  async function create() {
    if (!name.trim()) return setError({ name: "Enter a name" });
    setError({});
    onBusy(true);
    const result = await call<IngredientResource>("/api/v1/ingredients", "POST", { name, category, inStock });
    onBusy(false);
    if (result.ok) return onCreated(result.data);
    const named = result.details.fields?.find((issue) => issue.field === "name");
    if (named) return setError({ name: named.message });
    setError({ other: isSignedOut(result) ? "Not created. Your recipe draft is kept; sign in again." : describe(result) });
  }

  return (
    <form
      aria-label="New ingredient"
      noValidate
      className="space-y-3"
      onSubmit={(event) => {
        event.preventDefault();
        void create();
      }}
    >
      <RecipeField label="Name" error={error.name}>
        {(control) => (
          <input
            {...control}
            ref={first}
            maxLength={100}
            disabled={busy}
            value={name}
            onChange={(event) => setName(event.target.value)}
          />
        )}
      </RecipeField>
      <div role="group" aria-label="Category" className="flex flex-wrap gap-2">
        {CATEGORIES.map((value) => (
          <Chip key={value} selected={category === value} disabled={busy} onClick={() => setCategory(value)}>
            {categoryLabel(value)}
          </Chip>
        ))}
      </div>
      <Switch label="In stock now" showLabel checked={inStock} disabled={busy} onChange={setInStock} />
      {error.other && (
        <p role="alert" className={errorTextClass}>
          {error.other}
        </p>
      )}
      <Button type="submit" variant="primary" className="w-full" pending={busy} pendingLabel="Creating…">
        Create & add
      </Button>
    </form>
  );
}

export interface RecipeSheetProps {
  call: Call;
  /** The row being edited, or null while one is being added. */
  row: Row | null;
  /** Its 0-based place, and how many rows there are. */
  index: number;
  count: number;
  /** A fresh row for adding; kept here until Done. */
  blank: Row;
  ingredient: IngredientResource | undefined;
  loadError: string | undefined;
  errorFor: (sub: string) => string | undefined;
  onLoaded: (ingredient: IngredientResource) => void;
  onRetry: (ingredientId: string) => void;
  onChange: (patch: Partial<Row>) => void;
  onAdd: (row: Row) => void;
  onMove: (direction: 1 | -1) => void;
  onRemove: () => void;
  onClose: () => void;
  known: Record<string, IngredientResource>;
  fallbackFocusRef: FocusRef;
}

export function RecipeIngredientSheet(props: RecipeSheetProps) {
  const adding = props.row === null;
  const [pending, setPending] = useState(props.blank);
  const row = props.row ?? pending;
  const [step, setStep] = useState<"pick" | "create" | "amount">(row.ingredientId ? "amount" : "pick");
  const [search, setSearch] = useState("");
  const [creating, setCreating] = useState(false);
  const change = (patch: Partial<Row>) =>
    adding ? setPending((current) => ({ ...current, ...patch })) : props.onChange(patch);

  function pick(picked: IngredientResource) {
    props.onLoaded(picked);
    // A pin belongs to one ingredient, so it never survives a change.
    if (picked.id !== row.ingredientId) {
      change({ ingredientId: picked.id, ingredientName: picked.name, pinnedBottleId: null });
    }
    setStep("amount");
  }

  const title =
    step === "create"
      ? "New ingredient"
      : step === "pick"
        ? adding || !row.ingredientId
          ? "Add ingredient"
          : "Change ingredient"
        : adding
          ? "Amount & details"
          : "Edit ingredient";
  const back =
    step === "create"
      ? () => setStep("pick")
      : step === "pick"
        ? row.ingredientId
          ? () => setStep("amount")
          : undefined
        : adding
          ? () => setStep("pick")
          : undefined;

  return (
    <Sheet
      title={title}
      onDismiss={props.onClose}
      dismissable={!creating}
      onBack={back}
      backLabel={step === "amount" || step === "create" ? "Back to search" : "Back"}
      fallbackFocusRef={props.fallbackFocusRef}
    >
      {step === "pick" && (
        <IngredientPicker
          call={props.call}
          text={search}
          onText={setSearch}
          onPick={pick}
          onCreate={() => setStep("create")}
        />
      )}
      {step === "create" && (
        <CreateStep
          call={props.call}
          initialName={search.trim()}
          busy={creating}
          onBusy={setCreating}
          onCreated={pick}
        />
      )}
      {step === "amount" && (
        <AmountStep
          {...props}
          row={row}
          adding={adding}
          ingredient={adding ? props.known[row.ingredientId] : props.ingredient}
          change={change}
          onPickAgain={() => {
            setSearch("");
            setStep("pick");
          }}
          onDone={(done) => {
            if (adding) props.onAdd(done);
            props.onClose();
          }}
        />
      )}
    </Sheet>
  );
}

function AmountStep({
  row,
  adding,
  index,
  count,
  ingredient,
  loadError,
  errorFor,
  change,
  onRetry,
  onPickAgain,
  onMove,
  onRemove,
  onDone,
}: Omit<RecipeSheetProps, "row"> & {
  row: Row;
  adding: boolean;
  change: (patch: Partial<Row>) => void;
  onPickAgain: () => void;
  onDone: (row: Row) => void;
}) {
  const bottles = ingredient?.bottles ?? [];
  const heading = useStepFocus<HTMLHeadingElement>();
  // A quantity already on the row stays visible, so nothing is ever sent unseen.
  const showQuantity = !isUnmeasured(row.unit) || row.quantity !== "" || !!errorFor("quantity");
  const setUnit = (unit: string) => change({ unit, ...(isUnmeasured(unit) ? { quantity: "" } : {}) });
  // The unit as it was when the Unit field took focus; null while it does not have it.
  const unitBefore = useRef<string | null>(null);
  /**
   * The row once typing in Unit is over. Only a change to an unmeasured unit drops the quantity: passing
   * through the field keeps a stored "2 garnish". Not on change, as "top" also starts longer units.
   */
  function typed(): Row {
    const before = unitBefore.current;
    const changed = before !== null && before.trim().toLowerCase() !== row.unit.trim().toLowerCase();
    if (!changed || !isUnmeasured(row.unit) || row.quantity === "") return row;
    change({ quantity: "" });
    return { ...row, quantity: "" };
  }

  return (
    // Enter in a field means Done.
    <form
      aria-label="Recipe ingredient"
      noValidate
      className="space-y-3"
      onSubmit={(event) => {
        event.preventDefault();
        // Enter submits without a blur.
        onDone(typed());
      }}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 ref={heading} tabIndex={-1} className="min-w-0 font-semibold wrap-anywhere">
          {ingredient?.name ?? row.ingredientName}
        </h3>
        <Button onClick={onPickAgain}>Change ingredient</Button>
      </div>
      {errorFor("ingredientId") && <p className={errorTextClass}>{errorFor("ingredientId")}</p>}
      {showQuantity && (
        <RecipeField label="Quantity" error={errorFor("quantity")}>
          {(control) => (
            <input
              {...control}
              type="number"
              inputMode="decimal"
              step="any"
              min="0"
              value={row.quantity}
              onChange={(event) => change({ quantity: event.target.value })}
            />
          )}
        </RecipeField>
      )}
      <div role="group" aria-label="Common units" className="flex flex-wrap gap-2">
        {UNIT_CHOICES.map((unit) => (
          <Chip key={unit} selected={row.unit.trim().toLowerCase() === unit} onClick={() => setUnit(unit)}>
            {unit}
          </Chip>
        ))}
      </div>
      <RecipeField label="Unit" error={errorFor("unit")}>
        {(control) => (
          <input
            {...control}
            maxLength={32}
            value={row.unit}
            onChange={(event) => change({ unit: event.target.value })}
            onFocus={() => {
              unitBefore.current = row.unit;
            }}
            onBlur={() => {
              typed();
              unitBefore.current = null;
            }}
          />
        )}
      </RecipeField>
      {(bottles.length > 0 || row.pinnedBottleId || (!ingredient && loadError)) && (
        <RecipeField label="Specific bottle" error={errorFor("pinnedBottleId")}>
          {(control) => (
            <select
              {...control}
              value={row.pinnedBottleId ?? ""}
              onChange={(event) => change({ pinnedBottleId: event.target.value || null })}
            >
              <option value="">Any in-stock bottle (generic)</option>
              {row.pinnedBottleId && !bottles.some((bottle) => bottle.id === row.pinnedBottleId) && (
                <option value={row.pinnedBottleId}>
                  {ingredient ? "Bottle no longer available" : loadError ? "Specific bottle (not loaded)" : "Loading bottle…"}
                </option>
              )}
              {bottles.map((bottle) => (
                <option key={bottle.id} value={bottle.id}>
                  {bottle.brandName}
                </option>
              ))}
            </select>
          )}
        </RecipeField>
      )}
      {!ingredient && loadError && (
        <div role="alert" className="flex flex-wrap items-center gap-2">
          <p className={`${errorTextClass} min-w-0 break-words`}>Could not load bottles. {loadError}</p>
          <Button onClick={() => onRetry(row.ingredientId)}>Retry</Button>
        </div>
      )}
      <RecipeField label="Preparation note (optional)" error={errorFor("preparationNote")}>
        {(control) => (
          <input
            {...control}
            maxLength={150}
            value={row.preparationNote}
            onChange={(event) => change({ preparationNote: event.target.value })}
          />
        )}
      </RecipeField>
      <Switch label="Required" showLabel checked={row.isRequired} onChange={(isRequired) => change({ isRequired })} />
      {!adding && (
        <div className="flex flex-wrap gap-2">
          <Button disabled={index === 0} onClick={() => onMove(-1)}>
            <ChevronUpIcon />
            Move up
          </Button>
          <Button disabled={index === count - 1} onClick={() => onMove(1)}>
            <ChevronDownIcon />
            Move down
          </Button>
          <Button variant="danger" className="ml-auto" disabled={count === 1} onClick={onRemove}>
            <TrashIcon />
            Remove
          </Button>
        </div>
      )}
      <Button type="submit" variant="primary" className="w-full">
        Done
      </Button>
    </form>
  );
}
