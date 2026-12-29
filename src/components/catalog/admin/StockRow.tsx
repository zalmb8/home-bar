"use client";

import { useId, useState } from "react";

import { ChevronDownIcon, Switch } from "@/components/ui";
import type { IngredientResource, StockedBottleSummary } from "@/modules/catalog/read-service";

import { rowSubtitle } from "./stock-helpers";

const rowButton =
  "min-h-[56px] min-w-0 flex-1 rounded-lg py-2 text-left hover:bg-surface-raised active:bg-surface-pressed " +
  "focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent disabled:pointer-events-none";

/** The tappable name of a row, with what is stocked under it. */
function RowLabel({
  name,
  subtitle,
  out,
  disabled,
  onClick,
}: {
  name: string;
  subtitle: string;
  out: boolean;
  disabled: boolean;
  onClick: () => void;
}) {
  const subtitleId = useId();
  return (
    <button
      type="button"
      className={rowButton}
      aria-label={`Edit ${name}`}
      aria-describedby={subtitle ? subtitleId : undefined}
      disabled={disabled}
      onClick={onClick}
    >
      <span className={`block break-words px-1 font-medium ${out ? "text-ink-muted" : ""}`}>{name}</span>
      {subtitle && (
        <span id={subtitleId} className={`block truncate px-1 text-sm ${out ? "text-accent-2" : "text-ink-muted"}`}>
          {subtitle}
        </span>
      )}
    </button>
  );
}

export interface StockRowProps {
  ingredient: IngredientResource;
  hydrated: boolean;
  /** Requested values of the switches still being saved, by ingredient or bottle id. */
  pending: Readonly<Record<string, boolean>>;
  onToggle: (ingredient: IngredientResource, bottle: StockedBottleSummary | null, next: boolean) => void;
  onEdit: (ingredient: IngredientResource) => void;
  onEditBottle: (ingredient: IngredientResource, bottle: StockedBottleSummary) => void;
}

export function StockRow({ ingredient, hydrated, pending, onToggle, onEdit, onEditBottle }: StockRowProps) {
  const [expanded, setExpanded] = useState(false);
  const bottlesId = useId();
  const bottles = ingredient.bottles ?? [];
  const only = bottles.length === 1 ? bottles[0]! : null;
  const target = only?.id ?? ingredient.id;

  return (
    <li data-ingredient aria-label={ingredient.name} className="px-2">
      <div className="flex items-center gap-2">
        <RowLabel
          name={ingredient.name}
          subtitle={rowSubtitle(ingredient)}
          out={!ingredient.inStock}
          disabled={!hydrated}
          onClick={() => onEdit(ingredient)}
        />
        {bottles.length > 1 ? (
          <button
            type="button"
            aria-label={`${ingredient.name}: ${ingredient.inStockBottleCount} of ${bottles.length} bottles in stock`}
            aria-expanded={expanded}
            aria-controls={expanded ? bottlesId : undefined}
            disabled={!hydrated}
            className="inline-flex min-h-[44px] shrink-0 items-center gap-1 rounded-full border border-border-control px-3 text-sm tabular-nums hover:bg-surface-raised focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
            onClick={() => setExpanded((current) => !current)}
          >
            {ingredient.inStockBottleCount} of {bottles.length}
            <ChevronDownIcon className={expanded ? "rotate-180" : ""} />
          </button>
        ) : (
          <Switch
            label={`${ingredient.name} in stock`}
            className="shrink-0"
            stopPropagation
            disabled={!hydrated}
            pending={target in pending}
            checked={pending[target] ?? ingredient.inStock}
            onChange={(next) => onToggle(ingredient, only, next)}
          />
        )}
      </div>
      {expanded && bottles.length > 1 && (
        <ul id={bottlesId} aria-label={`${ingredient.name} bottles`} className="border-t border-border-subtle pl-4">
          {bottles.map((bottle) => (
            <li key={bottle.id} className="flex items-center gap-2">
              <RowLabel
                name={bottle.brandName}
                subtitle={[bottle.inStock ? "" : "Out", bottle.note].filter(Boolean).join(" · ")}
                out={!bottle.inStock}
                disabled={!hydrated}
                onClick={() => onEditBottle(ingredient, bottle)}
              />
              <Switch
                label={`${bottle.brandName} in stock`}
                className="shrink-0"
                stopPropagation
                disabled={!hydrated}
                pending={bottle.id in pending}
                checked={pending[bottle.id] ?? bottle.inStock}
                onChange={(next) => onToggle(ingredient, bottle, next)}
              />
            </li>
          ))}
        </ul>
      )}
    </li>
  );
}
