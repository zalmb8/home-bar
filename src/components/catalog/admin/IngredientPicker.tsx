"use client";

import { useEffect, useState } from "react";

import { Button, errorTextClass, inputFieldClass } from "@/components/ui";
import type { IngredientResource } from "@/modules/catalog/read-service";

import { describe } from "./api";
import { useStepFocus } from "./RecipeField";
import type { Call } from "./shared";

const PAGE_SIZE = 50;

interface Page {
  items: IngredientResource[];
  pagination: { offset: number; hasMore: boolean };
}

/** Server-side search over every ingredient, one page at a time, offering to create a missing one. */
export function IngredientPicker({
  call,
  text,
  onText,
  onPick,
  onCreate,
}: {
  call: Call;
  /** Held by the Sheet, so going Back from the create step keeps the search. */
  text: string;
  onText: (text: string) => void;
  onPick: (ingredient: IngredientResource) => void;
  onCreate: (name: string) => void;
}) {
  const [query, setQuery] = useState(() => ({ q: text.trim(), offset: 0 }));
  const [found, setFound] = useState<{ q: string; items: IngredientResource[]; hasMore: boolean } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const search = useStepFocus<HTMLInputElement>();
  const typed = text.trim();

  useEffect(() => {
    const timer = setTimeout(() => {
      const q = text.trim();
      setQuery((current) => (current.q === q ? current : { q, offset: 0 }));
    }, 200);
    return () => clearTimeout(timer);
  }, [text]);

  useEffect(() => {
    let stale = false;
    const params = new URLSearchParams({
      includeBottles: "true",
      limit: String(PAGE_SIZE),
      offset: String(query.offset),
      ...(query.q ? { q: query.q } : {}),
    });
    void call<Page>(`/api/v1/ingredients?${params}`).then((result) => {
      if (stale) return;
      if (!result.ok) return setError(describe(result));
      setError(null);
      setFound((current) => ({
        q: query.q,
        items: query.offset === 0 ? result.data.items : [...(current?.items ?? []), ...result.data.items],
        hasMore: result.data.pagination.hasMore,
      }));
    });
    return () => {
      stale = true;
    };
  }, [call, query]);

  // Nothing is offered until the results on screen are those of what is typed.
  const settled = found !== null && found.q === query.q && found.q === typed;
  const missing = settled && typed !== "" && !found.items.some((item) => item.name.toLowerCase() === typed.toLowerCase());

  return (
    <div className="min-h-[calc(90dvh-6rem)] space-y-2 sm:min-h-[60dvh]">
      <div className="sticky top-0 z-10 -mx-4 bg-surface px-4 py-1">
        <input
          ref={search}
          type="search"
          aria-label="Search ingredients"
          placeholder="Search ingredients"
          maxLength={100}
          className={inputFieldClass}
          value={text}
          onChange={(event) => onText(event.target.value)}
        />
      </div>
      {error && (
        <div role="alert" className="flex flex-wrap items-center gap-2">
          <p className={`${errorTextClass} min-w-0 break-words`}>{error}</p>
          {/* A new object, so the same search is sent again. */}
          <Button onClick={() => setQuery((current) => ({ ...current }))}>Retry</Button>
        </div>
      )}
      {missing && (
        <Button variant="primary" className="w-full wrap-anywhere" onClick={() => onCreate(typed)}>
          + Add “{typed}” to stock
        </Button>
      )}
      {found?.items.length === 0 && <p className="text-sm text-ink-muted">No ingredients found.</p>}
      <ul aria-label="Ingredient results" className="divide-y divide-border-subtle">
        {found?.items.map((ingredient) => (
          <li key={ingredient.id}>
            <Button variant="ghost" className="w-full" onClick={() => onPick(ingredient)}>
              <span className="w-full text-left wrap-anywhere">{ingredient.name}</span>
            </Button>
          </li>
        ))}
      </ul>
      {/* Hidden while a newer search is pending, so two result sets never mix. */}
      {settled && found.hasMore && (
        <Button onClick={() => setQuery((current) => ({ ...current, offset: found.items.length }))}>Load more</Button>
      )}
    </div>
  );
}
