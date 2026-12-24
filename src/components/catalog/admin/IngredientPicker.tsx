"use client";

import { useEffect, useState } from "react";

import { buttonSecondary, errorClass, inputClass } from "@/components/access/ui";
import type { IngredientResource } from "@/modules/catalog/read-service";

import { describe } from "./api";
import type { Call } from "./shared";

const PAGE_SIZE = 50;

interface Page {
  items: IngredientResource[];
  pagination: { offset: number; hasMore: boolean };
}

/** Server-side search over every ingredient, one page at a time. */
export function IngredientPicker({ call, onPick }: { call: Call; onPick: (ingredient: IngredientResource) => void }) {
  const [text, setText] = useState("");
  const [query, setQuery] = useState({ q: "", offset: 0 });
  const [found, setFound] = useState<{ q: string; items: IngredientResource[]; hasMore: boolean } | null>(null);
  const [error, setError] = useState<string | null>(null);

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

  return (
    <div className="space-y-2 rounded-lg border border-neutral-700 p-2">
      <input
        type="search"
        autoFocus
        aria-label="Search ingredients"
        placeholder="Search ingredients"
        maxLength={100}
        className={inputClass}
        value={text}
        onChange={(event) => setText(event.target.value)}
        // Enter must not submit the surrounding cocktail form.
        onKeyDown={(event) => event.key === "Enter" && event.preventDefault()}
      />
      {error && (
        <p role="alert" className={errorClass}>
          {error}
        </p>
      )}
      {found?.items.length === 0 && (
        <p className="text-sm text-neutral-400">
          No ingredients found. Add it on the{" "}
          <a className="inline-flex min-h-[44px] items-center underline" href="/admin/inventory">
            Inventory page
          </a>
          .
        </p>
      )}
      <ul aria-label="Ingredient results" className="max-h-64 space-y-1 overflow-y-auto">
        {found?.items.map((ingredient) => (
          <li key={ingredient.id}>
            <button
              type="button"
              className={`${buttonSecondary} w-full !justify-start break-words text-left`}
              onClick={() => onPick(ingredient)}
            >
              {ingredient.name}
            </button>
          </li>
        ))}
      </ul>
      {/* Hidden while a newer search is pending, so two result sets never mix. */}
      {found?.hasMore && found.q === query.q && found.q === text.trim() && (
        <button
          type="button"
          className={buttonSecondary}
          onClick={() => setQuery((current) => ({ ...current, offset: found.items.length }))}
        >
          Load more
        </button>
      )}
    </div>
  );
}
