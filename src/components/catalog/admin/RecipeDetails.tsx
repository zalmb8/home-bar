"use client";

// The collapsed "Details & tags" card: everything a recipe can be saved without.
import { useId } from "react";

import {
  Button,
  ChevronDownIcon,
  ChevronUpIcon,
  CloseIcon,
  surfaceCardClass,
  textClass,
} from "@/components/ui";

import { detailsSummary, type Form } from "./recipe-helpers";
import { RecipeField } from "./RecipeField";

function Chips({
  id,
  label,
  max,
  values,
  pending,
  error,
  setPending,
  onChange,
}: {
  id: string;
  label: string;
  max: number;
  values: string[];
  pending: string;
  error?: string;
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
      <div className="flex items-start gap-2">
        <div className="min-w-0 flex-1">
          <RecipeField id={id} label={`${label} (up to ${max})`} error={error}>
            {(control) => (
              <input
                {...control}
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
            )}
          </RecipeField>
        </div>
        {/* Level with the input, under its label. */}
        <Button aria-label={`Add to ${label}`} className="mt-6" onClick={add}>
          Add
        </Button>
      </div>
      {values.length > 0 && (
        <ul className="flex flex-wrap gap-2">
          {values.map((value) => (
            <li key={value}>
              <Button
                aria-label={`Remove ${value}`}
                className="max-w-full break-all"
                onClick={() => onChange(values.filter((other) => other !== value))}
              >
                {value}
                <CloseIcon />
              </Button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

export function RecipeDetails({
  form,
  set,
  open,
  onToggle,
  idFor,
  errorFor,
}: {
  form: Form;
  set: (patch: Partial<Form>) => void;
  open: boolean;
  onToggle: () => void;
  idFor: (target: string) => string;
  errorFor: (target: string) => string | undefined;
}) {
  const panel = useId();
  return (
    <div className={surfaceCardClass.replace(" p-4", " p-2")}>
      <button
        type="button"
        aria-expanded={open}
        aria-controls={open ? panel : undefined}
        onClick={onToggle}
        className="flex min-h-[44px] w-full items-center justify-between gap-2 rounded-lg px-2 py-1 text-left focus-visible:outline-2 focus-visible:outline-accent"
      >
        <span className="min-w-0">
          <span className={`block ${textClass.heading}`}>Details & tags</span>
          <span className="block text-sm text-ink-muted wrap-anywhere">{detailsSummary(form)}</span>
        </span>
        {open ? <ChevronUpIcon className="shrink-0" /> : <ChevronDownIcon className="shrink-0" />}
      </button>
      {open && (
        <div id={panel} className="space-y-3 p-2">
          <RecipeField id={idFor("baseSpirit")} label="Base spirit" error={errorFor("baseSpirit")}>
            {(control) => (
              <input
                {...control}
                maxLength={50}
                value={form.baseSpirit}
                onChange={(event) => set({ baseSpirit: event.target.value })}
              />
            )}
          </RecipeField>
          <Chips
            id={idFor("flavorProfiles")}
            label="Flavor profiles"
            max={10}
            values={form.flavorProfiles}
            pending={form.pendingFlavor}
            error={errorFor("flavorProfiles")}
            setPending={(pendingFlavor) => set({ pendingFlavor })}
            onChange={(flavorProfiles) => set({ flavorProfiles })}
          />
          <Chips
            id={idFor("tags")}
            label="Tags"
            max={15}
            values={form.tags}
            pending={form.pendingTag}
            error={errorFor("tags")}
            setPending={(pendingTag) => set({ pendingTag })}
            onChange={(tags) => set({ tags })}
          />
          <RecipeField id={idFor("preparationNotes")} label="Preparation notes" error={errorFor("preparationNotes")}>
            {(control) => (
              <textarea
                {...control}
                rows={2}
                maxLength={1000}
                value={form.preparationNotes}
                onChange={(event) => set({ preparationNotes: event.target.value })}
              />
            )}
          </RecipeField>
          <RecipeField id={idFor("attribution")} label="Attribution" error={errorFor("attribution")}>
            {(control) => (
              <input
                {...control}
                maxLength={200}
                value={form.attribution}
                onChange={(event) => set({ attribution: event.target.value })}
              />
            )}
          </RecipeField>
        </div>
      )}
    </div>
  );
}
