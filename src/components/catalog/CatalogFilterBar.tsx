"use client";

import { useRouter } from "next/navigation";
import { useEffect, useRef, useState, type FormEvent, type MouseEvent as ReactMouseEvent } from "react";

import { Button, ChipLink, CloseIcon, inputFieldClass, SearchIcon, SegmentedNav } from "@/components/ui";
import { useHydrated } from "@/components/access/ui";

import { CatalogFilterSheet, FACETS, type FacetSelection } from "./CatalogFilterSheet";
import type { CatalogFacets, CocktailSort } from "./types";

const DEBOUNCE_MS = 200;
export interface CatalogFilterBarProps {
  /** The applied filters as a query string; no `offset`, `notice` or `authError`. */
  search: string;
  q: string;
  /** Counts for the applied filters. */
  facets: CatalogFacets;
}

const href = (search: URLSearchParams) => {
  const query = search.toString();
  return query ? `/?${query}` : "/";
};

function setSearchText(search: URLSearchParams, value: string) {
  if (value.trim()) search.set("q", value.trim());
  else search.delete("q");
}

const opensElsewhere = (event: MouseEvent) =>
  event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey;

export function CatalogFilterBar({ search, q, facets }: CatalogFilterBarProps) {
  const router = useRouter();
  const [text, setText] = useState(q);
  const [shownQ, setShownQ] = useState(q);
  const [sentQ, setSentQ] = useState(q);
  const [shownSearch, setShownSearch] = useState(search);
  // The query last asked for, until the server answers. Later changes build on it.
  const [requested, setRequested] = useState<string | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const root = useRef<HTMLDivElement>(null);
  const current = requested ?? search;
  const [sheetOpen, setSheetOpen] = useState(false);
  const filterButton = useRef<HTMLButtonElement>(null);
  const hydrated = useHydrated();
  const latest = useRef(current);
  useEffect(() => {
    latest.current = current;
  });

  // Follow the URL when something else changed it, without overwriting what is being typed.
  if (search !== shownSearch) {
    setShownSearch(search);
    setRequested(null);
  }
  if (q !== shownQ) {
    setShownQ(q);
    if (q !== sentQ) {
      setText(q);
      setSentQ(q);
    }
  }

  // A tapped link wins over a pending search, which would otherwise replace the new page.
  useEffect(() => {
    function onClick(event: MouseEvent) {
      const link = (event.target as Element).closest?.("a[href]");
      if (!link || opensElsewhere(event)) return;
      clearTimeout(timer.current);
      // The bar's own links carry the typed text; any other link abandons it.
      if (root.current?.contains(link)) return;
      // Only real changes: React replays a queued same-value update over the next page's state.
      if (requested !== null) setRequested(null);
      if (text !== shownQ) setText(shownQ);
      if (sentQ !== shownQ) setSentQ(shownQ);
    }
    document.addEventListener("click", onClick, true);
    return () => document.removeEventListener("click", onClick, true);
  });
  useEffect(() => () => clearTimeout(timer.current), []);

  /** The current query with the typed text and one change. Any change restarts from page one. */
  function change(update: (next: URLSearchParams) => void) {
    const next = new URLSearchParams(current);
    setSearchText(next, text);
    update(next);
    return href(next);
  }

  function request(target: string) {
    clearTimeout(timer.current);
    const query = target.slice(2);
    latest.current = query;
    setRequested(query);
    setSentQ(text.trim());
  }

  function pushSearch(value: string) {
    clearTimeout(timer.current);
    const next = new URLSearchParams(latest.current);
    setSearchText(next, value);
    next.delete("authError");
    latest.current = next.toString();
    setRequested(latest.current);
    setSentQ(value.trim());
    router.replace(href(next), { scroll: false });
  }

  function onType(value: string) {
    setText(value);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => pushSearch(value), DEBOUNCE_MS);
  }

  function onSubmit(event: FormEvent) {
    event.preventDefault();
    pushSearch(text);
  }

  const barLink = (target: string) => ({
    href: target,
    replace: true,
    scroll: false,
    prefetch: false,
    onClick: (event: ReactMouseEvent) => {
      // eslint-disable-next-line react-hooks/refs -- false positive: `request` runs on click, not during render
      if (!opensElsewhere(event.nativeEvent)) request(target);
    },
  });

  const applied = new URLSearchParams(current);
  const makeableOnly = applied.get("makeableOnly") !== "false";
  const brand = applied.get("brand");

  const toggle = (label: string, value: boolean) => {
    const link = barLink(change((next) => (value ? next.delete("makeableOnly") : next.set("makeableOnly", "false"))));
    return { href: link.href, label, current: makeableOnly === value, onClick: link.onClick };
  };

  const sort = (applied.get("sort") ?? "name") as CocktailSort;
  const selection: FacetSelection = {
    baseSpirit: applied.getAll("baseSpirit"),
    flavorProfile: applied.getAll("flavorProfile"),
    tag: applied.getAll("tag"),
  };
  const activeCount = FACETS.reduce((total, [key]) => total + selection[key].length, sort === "name" ? 0 : 1);

  function applySheet(nextSort: CocktailSort, next: FacetSelection) {
    const target = change((search) => {
      for (const [key] of FACETS) {
        search.delete(key);
        for (const value of next[key]) search.append(key, value);
      }
      // Last, as in the page's own links.
      search.delete("sort");
      if (nextSort !== "name") search.set("sort", nextSort);
    });
    setSheetOpen(false);
    request(target);
    router.replace(target, { scroll: false });
  }

  return (
    <div ref={root} className="sticky top-0 z-20 -mx-4 space-y-2 bg-bg/95 px-4 py-2 backdrop-blur-sm">
      <div className="flex gap-2">
        {/* Submitting works as a plain GET before the script has loaded. */}
        <form action="/" method="get" role="search" onSubmit={onSubmit} className="relative min-w-0 flex-1">
          {[...applied]
            .filter(([key]) => key !== "q")
            .map(([key, value], index) => (
              <input key={index} type="hidden" name={key} value={value} />
            ))}
          {/* Not on narrow phones, where it would cut off the hint. */}
          <SearchIcon className="pointer-events-none absolute top-1/2 left-3 hidden -translate-y-1/2 text-ink-muted sm:block" />
          <input
            type="search"
            name="q"
            value={text}
            maxLength={200}
            onChange={(event) => onType(event.target.value)}
            aria-label="Search drinks"
            placeholder="Search drinks or bottles"
            // Smaller placeholder so the whole hint fits 360px; typed text stays 16px (no iOS zoom).
            className={`${inputFieldClass} text-ellipsis sm:pl-9 placeholder:text-sm sm:placeholder:text-base`}
          />
        </form>
        <Button
          ref={filterButton}
          className="shrink-0 tabular-nums"
          aria-haspopup="dialog"
          disabled={!hydrated}
          onClick={() => setSheetOpen(true)}
        >
          Filter{activeCount > 0 && ` (${activeCount})`}
        </Button>
      </div>

      <SegmentedNav
        ariaLabel="Availability"
        className="tabular-nums md:max-w-md"
        options={[
          toggle(`Ready to make (${facets.makeableTotal})`, true),
          toggle(`All drinks (${facets.allTotal})`, false),
        ]}
      />

      {brand !== null && (
        <ChipLink
          {...barLink(change((next) => next.delete("brand")))}
          aria-label={`Clear brand filter ${brand}`}
          selected
        >
          Brand: {brand}
          <CloseIcon />
        </ChipLink>
      )}

      {sheetOpen && (
        <CatalogFilterSheet
          serverSearch={search}
          initialFacets={facets}
          scope={{ makeableOnly, q: text.trim(), brand }}
          initialSort={sort}
          initialSelection={selection}
          returnFocusRef={filterButton}
          onDismiss={() => setSheetOpen(false)}
          onApply={applySheet}
        />
      )}
    </div>
  );
}
