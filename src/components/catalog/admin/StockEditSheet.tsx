"use client";

// Every Stock form and confirmation, as steps of one Sheet: dialogs are never nested.
import { useEffect, useRef, useState, type ReactNode } from "react";

import { Button, CheckIcon, describeActionError, Sheet, type FocusRef } from "@/components/ui";
import type { IngredientResource, StockedBottleSummary } from "@/modules/catalog/read-service";

import { describe, type Failure } from "./api";
import { clearDraft, draftKeys } from "./draft-storage";
import { isSignedOut, type Call } from "./shared";
import { changeBottle, withBottles } from "./stock-helpers";
import { bottleFields, DraftForm, ingredientFields, Problem, type BottleForm, type IngredientForm } from "./StockDraftForm";

export type SheetStep =
  | { name: "new" }
  | { name: "ingredient"; id: string; notice?: string }
  | { name: "new-bottle"; id: string }
  | { name: "delete-ingredient"; id: string }
  /** `fromList`: opened from a list row or a draft, so saving closes the Sheet. */
  | { name: "bottle" | "delete-bottle"; id: string; bottleId: string; fromList: boolean };

/** The draft a step's form keeps, so the banner can leave the open one out. */
export function stepDraftKey(step: SheetStep | null): string | null {
  switch (step?.name) {
    case "new":
      return draftKeys.newIngredient;
    case "ingredient":
      return draftKeys.ingredient(step.id);
    case "new-bottle":
      return draftKeys.newBottle(step.id);
    case "bottle":
    case "delete-bottle":
      return draftKeys.bottle(step.bottleId);
    default:
      return null;
  }
}

/** Takes focus when the Sheet swaps to a new step. */
function StepHeading({ children }: { children: ReactNode }) {
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    const frame = requestAnimationFrame(() => {
      // Never out from under someone already typing.
      if (!document.activeElement?.matches("input, select, textarea")) heading.current?.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, []);
  return (
    <h3 ref={heading} tabIndex={-1} className="sr-only">
      {children}
    </h3>
  );
}

interface AffectedResponse {
  affectedMakeableCocktailCount: number;
}
type BottleResponse = AffectedResponse & { bottle: StockedBottleSummary };

export interface StockEditSheetProps {
  step: SheetStep;
  /** The record the step is about; absent only for `new`. */
  ingredient?: IngredientResource;
  categories: readonly string[];
  call: Call;
  /** Writes a confirmed change into this ingredient's record. */
  apply: (id: string, change: (current: IngredientResource) => IngredientResource) => void;
  /** Swaps the step, or closes the Sheet with `null`. */
  onStep: (step: SheetStep | null) => void;
  toast: (message: string) => void;
  toastError: (message: string) => void;
  onSaveSettled: () => void;
  onCreated: () => void;
  onDeleted: (id: string) => void;
  /** A bottle was added or removed, which can change the header totals. */
  onBottlesChanged: () => void;
  returnFocusRef: FocusRef;
  fallbackFocusRef: FocusRef;
}

const affectedPhrase = ({ affectedMakeableCocktailCount: count }: AffectedResponse) =>
  `Saved. ${count === 0 ? "No drinks" : `${count} ${count === 1 ? "drink" : "drinks"}`} affected.`;

export function StockEditSheet(props: StockEditSheetProps) {
  const { step, ingredient, categories, call, apply, onStep, toast, onSaveSettled } = props;
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<Failure | null>(null);

  const go = (next: SheetStep | null) => {
    setFailure(null);
    onStep(next);
  };
  const failedOffScreen = (action: string) => (result: Failure) =>
    props.toastError(describeActionError(action, isSignedOut(result) ? "Sign in again." : describe(result)));
  const bottle =
    step.name === "bottle" || step.name === "delete-bottle"
      ? ingredient?.bottles?.find((one) => one.id === step.bottleId)
      : undefined;

  async function deleteIngredient(target: IngredientResource) {
    setBusy(true);
    setFailure(null);
    const result = await call(`/api/v1/ingredients/${target.id}`, "DELETE");
    setBusy(false);
    if (!result.ok) return setFailure(result);
    clearDraft(draftKeys.ingredient(target.id));
    clearDraft(draftKeys.newBottle(target.id));
    props.onDeleted(target.id);
    toast(`${target.name} deleted.`);
  }

  async function deleteBottle(parent: IngredientResource, target: StockedBottleSummary) {
    setBusy(true);
    setFailure(null);
    const result = await call<{ revertedToDirectOutOfStock: boolean }>(`/api/v1/bottles/${target.id}`, "DELETE");
    setBusy(false);
    if (!result.ok) return setFailure(result);
    clearDraft(draftKeys.bottle(target.id));
    apply(parent.id, (current) =>
      withBottles(
        current,
        (current.bottles ?? []).filter((other) => other.id !== target.id),
      ),
    );
    props.onBottlesChanged();
    go({
      name: "ingredient",
      id: parent.id,
      notice: result.data.revertedToDirectOutOfStock
        ? `Bottle deleted. ${parent.name} is now tracked directly and Out of Stock.`
        : "Bottle deleted.",
    });
  }

  let title = "New ingredient";
  let back: (() => void) | undefined;
  let content: ReactNode = null;

  if (step.name === "new") {
    content = (
      <DraftForm<IngredientForm>
        key={draftKeys.newIngredient}
        label="New ingredient"
        draftKey={draftKeys.newIngredient}
        baseline={{ name: "", category: "spirit" }}
        call={call}
        url="/api/v1/ingredients"
        method="POST"
        body={(value) => value}
        onBusy={setBusy}
        onFailedOffScreen={failedOffScreen("add the ingredient")}
        onSaveSettled={onSaveSettled}
        onSaved={(_, __, onScreen) => {
          if (onScreen) go(null);
          toast("Ingredient added.");
          props.onCreated();
        }}
        onCancel={() => go(null)}
      >
        {ingredientFields(categories)}
      </DraftForm>
    );
  } else if (ingredient) {
    const { id } = ingredient;
    const toIngredient = () => go({ name: "ingredient", id });
    if (step.name === "ingredient") {
      title = `Edit ingredient ${ingredient.name}`;
      content = (
        <>
          <p role="status" className={step.notice ? "text-sm text-ready" : "sr-only"}>
            {step.notice}
          </p>
          <DraftForm<IngredientForm, IngredientResource>
            key={draftKeys.ingredient(id)}
            label={title}
            draftKey={draftKeys.ingredient(id)}
            baseline={{ name: ingredient.name, category: ingredient.category }}
            updatedAt={ingredient.updatedAt}
            call={call}
            url={`/api/v1/ingredients/${id}`}
            method="PATCH"
            body={({ name, category }) => ({ name, category })}
            savedForm={({ name, category }) => ({ name, category })}
            savedUpdatedAt={(data) => data.updatedAt}
            keptMessage="Ingredient saved. Changes made while saving are not saved yet."
            onFailedOffScreen={failedOffScreen(`save ${ingredient.name}`)}
            onSaveSettled={onSaveSettled}
            onSaved={({ name, category, updatedAt }, keepForm, onScreen) => {
              apply(id, (current) => ({ ...current, name, category, updatedAt }));
              if (keepForm) return;
              if (onScreen) go(null);
              toast("Ingredient saved.");
            }}
            onCancel={() => go(null)}
          >
            {ingredientFields(categories)}
          </DraftForm>
          <div className="space-y-2 border-t border-border-subtle pt-3">
            {!!ingredient.bottles?.length && (
              <ul aria-label={`${ingredient.name} bottles`} className="divide-y divide-border-subtle">
                {ingredient.bottles.map((one) => (
                  <li key={one.id} className="flex items-center justify-between gap-2 py-2">
                    <div className="min-w-0">
                      <p className="break-words font-medium">{one.brandName}</p>
                      <p className="break-words text-sm text-ink-muted">
                        {[one.inStock ? "In stock" : "Out", one.note].filter(Boolean).join(" · ")}
                      </p>
                    </div>
                    <Button
                      className="shrink-0"
                      aria-label={`Edit ${one.brandName}`}
                      onClick={() => go({ name: "bottle", id, bottleId: one.id, fromList: false })}
                    >
                      Edit
                    </Button>
                  </li>
                ))}
              </ul>
            )}
            <div className="flex flex-wrap justify-between gap-2">
              <Button onClick={() => go({ name: "new-bottle", id })}>Add bottle</Button>
              <Button variant="danger" onClick={() => go({ name: "delete-ingredient", id })}>
                Delete ingredient
              </Button>
            </div>
          </div>
        </>
      );
    } else if (step.name === "new-bottle") {
      title = `New bottle under ${ingredient.name}`;
      back = toIngredient;
      content = (
        <DraftForm<BottleForm, BottleResponse>
          key={draftKeys.newBottle(id)}
          label={title}
          draftKey={draftKeys.newBottle(id)}
          baseline={{ brandName: "", inStock: true, note: "" }}
          call={call}
          url={`/api/v1/ingredients/${id}/bottles`}
          method="POST"
          body={(value) => value}
          onBusy={setBusy}
          onFailedOffScreen={failedOffScreen("add the bottle")}
          onSaveSettled={onSaveSettled}
          onSaved={(data, _, onScreen) => {
            const added = data.bottle;
            apply(id, (current) => ({
              ...withBottles(
                current,
                [...(current.bottles ?? []), added].sort(
                  (a, b) => a.brandName.localeCompare(b.brandName, "en") || a.id.localeCompare(b.id),
                ),
              ),
              updatedAt: added.updatedAt,
            }));
            props.onBottlesChanged();
            if (onScreen) go({ name: "ingredient", id, notice: affectedPhrase(data) });
            else toast(affectedPhrase(data));
          }}
          onCancel={toIngredient}
        >
          {(value, set) => (
            <>
              {bottleFields(value, set)}
              <Button aria-pressed={value.inStock} onClick={() => set({ inStock: !value.inStock })}>
                {value.inStock && <CheckIcon className="text-ready" />}
                {value.inStock ? "Starts in stock" : "Starts out of stock"}
              </Button>
            </>
          )}
        </DraftForm>
      );
    } else if (step.name === "delete-ingredient") {
      title = `Delete ${ingredient.name}?`;
      back = toIngredient;
      content = (
        <Confirm
          body="This removes the ingredient from inventory."
          confirmLabel="Delete ingredient"
          busy={busy}
          onConfirm={() => void deleteIngredient(ingredient)}
          onCancel={toIngredient}
        >
          <Problem failure={failure} />
        </Confirm>
      );
    } else if (bottle) {
      const bottleId = bottle.id;
      const toBottle = () => go({ name: "bottle", id, bottleId, fromList: step.fromList });
      if (step.name === "bottle") {
        title = `Edit bottle ${bottle.brandName}`;
        back = toIngredient;
        content = (
          <>
            <DraftForm<BottleForm, BottleResponse>
              key={draftKeys.bottle(bottleId)}
              label={title}
              draftKey={draftKeys.bottle(bottleId)}
              baseline={{ brandName: bottle.brandName, inStock: bottle.inStock, note: bottle.note ?? "" }}
              updatedAt={bottle.updatedAt}
              call={call}
              url={`/api/v1/bottles/${bottleId}`}
              method="PATCH"
              // Stock is left to the switch, so an old draft cannot undo a later tap.
              body={({ brandName, note }) => ({ brandName, note })}
              savedForm={({ bottle: saved }) => ({
                brandName: saved.brandName,
                inStock: saved.inStock,
                note: saved.note ?? "",
              })}
              savedUpdatedAt={(data) => data.bottle.updatedAt}
              keptMessage="Bottle saved. Changes made while saving are not saved yet."
              onFailedOffScreen={failedOffScreen(`save ${bottle.brandName}`)}
              onSaveSettled={onSaveSettled}
              onSaved={(data, keepForm, onScreen) => {
                const { brandName, note, updatedAt } = data.bottle;
                apply(id, (current) => ({ ...changeBottle(bottleId, { brandName, note, updatedAt })(current), updatedAt }));
                if (keepForm) return;
                if (onScreen && !step.fromList) return go({ name: "ingredient", id, notice: "Bottle saved." });
                if (onScreen) go(null);
                toast("Bottle saved.");
              }}
              onCancel={() => (step.fromList ? go(null) : toIngredient())}
            >
              {bottleFields}
            </DraftForm>
            <div className="border-t border-border-subtle pt-3">
              <Button variant="danger" onClick={() => go({ ...step, name: "delete-bottle" })}>
                Delete bottle
              </Button>
            </div>
          </>
        );
      } else {
        title = `Delete ${bottle.brandName}?`;
        back = toBottle;
        content = (
          <Confirm
            body={
              ingredient.bottleCount === 1
                ? `Deleting the last bottle under ${ingredient.name} will revert ${ingredient.name} to direct tracking and default it to Out of Stock.`
                : "This removes the bottle from inventory."
            }
            confirmLabel="Delete bottle"
            busy={busy}
            onConfirm={() => void deleteBottle(ingredient, bottle)}
            onCancel={toBottle}
          >
            <Problem failure={failure} verb="pinned by" />
          </Confirm>
        );
      }
    }
  }

  return (
    <Sheet
      title={title}
      onDismiss={() => go(null)}
      dismissable={!busy}
      onBack={back}
      returnFocusRef={props.returnFocusRef}
      fallbackFocusRef={props.fallbackFocusRef}
    >
      <StepHeading key={`${step.name}:${"id" in step ? step.id : ""}`}>{title}</StepHeading>
      {content}
    </Sheet>
  );
}

function Confirm({
  body,
  confirmLabel,
  busy,
  onConfirm,
  onCancel,
  children,
}: {
  body: string;
  confirmLabel: string;
  busy: boolean;
  onConfirm: () => void;
  onCancel: () => void;
  children: ReactNode;
}) {
  return (
    <>
      <p className="break-words">{body}</p>
      {children}
      <div className="flex flex-wrap justify-end gap-2">
        <Button disabled={busy} onClick={onCancel}>
          Cancel
        </Button>
        <Button variant="danger-solid" pending={busy} onClick={onConfirm}>
          {confirmLabel}
        </Button>
      </div>
    </>
  );
}
