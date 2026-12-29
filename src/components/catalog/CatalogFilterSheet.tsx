"use client";

import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";

import { Button, Chip, SegmentedControl, Sheet, textClass, type FocusRef } from "@/components/ui";

import type { CatalogFacets, CocktailSort } from "./types";

const SORTS: readonly { value: CocktailSort; label: string }[] = [
  { value: "name", label: "A–Z" },
  { value: "-rating", label: "Top rated" },
  { value: "-createdAt", label: "Newest" },
];

const COUNTS_TIMEOUT_MS = 15_000;

/** URL key, group title and the matching list of counts. */
export const FACETS = [
  ["baseSpirit", "Base spirit", "baseSpirits"],
  ["flavorProfile", "Flavor", "flavorProfiles"],
  ["tag", "Tags", "tags"],
] as const;

export type FacetSelection = Record<(typeof FACETS)[number][0], string[]>;

/** What the counts depend on besides the facets. */
interface Scope {
  makeableOnly: boolean;
  q: string;
  brand: string | null;
}

/** The counts request for these filters, in one canonical order so that equal filters compare equal. */
function facetsQuery({ makeableOnly, q, brand }: Scope, selection: FacetSelection): string {
  const query = new URLSearchParams();
  if (!makeableOnly) query.set("makeableOnly", "false");
  if (q) query.set("q", q);
  if (brand) query.set("brand", brand);
  for (const [key] of FACETS) {
    for (const value of [...selection[key]].sort()) query.append(key, value);
  }
  return query.toString();
}

function serverQuery(search: string): string {
  const applied = new URLSearchParams(search);
  return facetsQuery(
    { makeableOnly: applied.get("makeableOnly") !== "false", q: applied.get("q") ?? "", brand: applied.get("brand") },
    {
      baseSpirit: applied.getAll("baseSpirit"),
      flavorProfile: applied.getAll("flavorProfile"),
      tag: applied.getAll("tag"),
    },
  );
}

export interface CatalogFilterSheetProps {
  /** The query string the server rendered `initialFacets` for. */
  serverSearch: string;
  initialFacets: CatalogFacets;
  scope: Scope;
  initialSort: CocktailSort;
  initialSelection: FacetSelection;
  returnFocusRef: FocusRef;
  onDismiss: () => void;
  onApply: (sort: CocktailSort, selection: FacetSelection) => void;
}

/** Edits a draft of the sort and facets, with live counts. Nothing changes until it is applied. */
export function CatalogFilterSheet({
  serverSearch,
  initialFacets,
  scope,
  initialSort,
  initialSelection,
  returnFocusRef,
  onDismiss,
  onApply,
}: CatalogFilterSheetProps) {
  const router = useRouter();
  const [sort, setSort] = useState(initialSort);
  const [selection, setSelection] = useState(initialSelection);
  // The last answer from the counts endpoint; `facets` is null if that request failed.
  const [fetched, setFetched] = useState<{ query: string; facets: CatalogFacets | null } | null>(null);
  const query = facetsQuery(scope, selection);
  const fromServer = query === serverQuery(serverSearch);

  useEffect(() => {
    if (fromServer) return;
    // Aborting also guards the order: a superseded request can no longer set anything.
    const controller = new AbortController();
    const { signal } = controller;
    // A request that never answers counts as failed.
    const timer = setTimeout(() => {
      setFetched({ query, facets: null });
      controller.abort();
    }, COUNTS_TIMEOUT_MS);
    void (async () => {
      try {
        const response = await fetch(`/api/v1/cocktails/facets?${query}`, { signal });
        const body = await response.json().catch(() => null);
        if (signal.aborted) return;
        clearTimeout(timer);
        if (response.status === 401 || (response.status === 403 && body?.error?.code === "FORBIDDEN_SCOPE")) {
          router.replace("/gate");
          return;
        }
        setFetched({ query, facets: response.ok ? (body as CatalogFacets | null) : null });
      } catch {
        clearTimeout(timer);
        if (!signal.aborted) setFetched({ query, facets: null });
      }
    })();
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [query, fromServer, router]);

  const answer = fromServer ? initialFacets : fetched?.query === query ? fetched.facets : undefined;
  const loading = answer === undefined;
  const failed = answer === null;
  // While a request is running the previous counts stay up.
  const counts = failed ? null : (answer ?? fetched?.facets ?? initialFacets);

  function toggle(key: keyof FacetSelection, value: string) {
    setSelection((previous) => ({
      ...previous,
      [key]: previous[key].includes(value) ? previous[key].filter((other) => other !== value) : [...previous[key], value],
    }));
  }

  const total = counts?.total;
  // With no facet left to remove, an empty result can still be applied.
  const deadEnd = total === 0 && FACETS.some(([key]) => selection[key].length > 0);
  const showLabel =
    total === undefined ? "Show drinks" : deadEnd ? "No matching drinks" : `Show ${total} drink${total === 1 ? "" : "s"}`;

  return (
    <Sheet title="Filter & sort" onDismiss={onDismiss} returnFocusRef={returnFocusRef}>
      <div className="space-y-1">
        <p className={textClass.small}>Sort</p>
        <SegmentedControl ariaLabel="Sort" options={SORTS} value={sort} onChange={setSort} />
      </div>

      {FACETS.map(([key, title, list]) => {
        const listed = (counts ?? initialFacets)[list];
        // A selected value that no drink has any more still needs a chip to switch it off.
        const values = [...new Set([...listed.map((facet) => facet.value), ...selection[key]])];
        if (values.length === 0) return null;
        return (
          <div key={key} role="group" aria-label={title} className="space-y-1">
            <p className={textClass.small}>{title}</p>
            <div className="flex flex-wrap gap-2">
              {values.map((value) => {
                const selected = selection[key].includes(value);
                const count = counts ? (listed.find((facet) => facet.value === value)?.count ?? 0) : null;
                return (
                  <Chip
                    key={value}
                    selected={selected}
                    disabled={!selected && count === 0}
                    onClick={() => toggle(key, value)}
                  >
                    {value}
                    {count !== null && <span className="text-ink-muted tabular-nums"> {count}</span>}
                  </Chip>
                );
              })}
            </div>
          </div>
        );
      })}

      {failed && (
        <p role="status" className="text-sm text-accent-2">
          Couldn&apos;t update the counts. You can still show the drinks, or change a filter to try again.
        </p>
      )}

      {/* Stays in reach however long the lists are. */}
      <div className="sticky bottom-0 -mx-4 -mb-4 flex gap-2 border-t border-border-subtle bg-surface p-4">
        <Button
          onClick={() => {
            setSort("name");
            setSelection({ baseSpirit: [], flavorProfile: [], tag: [] });
          }}
        >
          Clear
        </Button>
        <Button
          variant="primary"
          className="flex-1 tabular-nums"
          aria-busy={loading || undefined}
          disabled={deadEnd}
          onClick={() => onApply(sort, selection)}
        >
          {showLabel}
        </Button>
      </div>
    </Sheet>
  );
}
