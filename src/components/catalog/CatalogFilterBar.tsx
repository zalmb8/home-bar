"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState, type FormEvent, type MouseEvent as ReactMouseEvent } from "react";

const DEBOUNCE_MS = 200;
const SORTS = [
  ["name", "A–Z"],
  ["-rating", "Top Rated"],
  ["-createdAt", "Newest"],
] as const;
const FACETS = [
  ["baseSpirit", "Base spirit"],
  ["flavorProfile", "Flavor"],
  ["tag", "Tags"],
] as const;

type FacetKey = (typeof FACETS)[number][0];

export interface CatalogFilterBarProps {
  /** The applied filters as a query string; no `offset`, `notice` or `authError`. */
  search: string;
  q: string;
  facets: Record<FacetKey, string[]>;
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

const chip =
  "inline-flex min-h-[44px] min-w-[44px] max-w-full items-center justify-center rounded-full border px-3 py-1 text-center text-sm wrap-anywhere";
const chipOn = `${chip} border-amber-400 bg-amber-400 text-neutral-950`;
const chipOff = `${chip} border-neutral-600 text-neutral-100`;
const field = "min-h-[44px] min-w-0 rounded-lg border border-neutral-600 bg-neutral-900 px-3 text-base";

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

  const toggle = (label: string, value: boolean) => (
    <Link
      {...barLink(change((next) => (value ? next.delete("makeableOnly") : next.set("makeableOnly", "false"))))}
      aria-current={makeableOnly === value ? "true" : undefined}
      className={`inline-flex min-h-[44px] flex-1 items-center justify-center rounded-lg px-2 text-center text-sm font-medium ${
        makeableOnly === value ? "bg-amber-400 text-neutral-950" : "text-neutral-200"
      }`}
    >
      {label}
    </Link>
  );

  const activeCount = FACETS.reduce((total, [key]) => total + applied.getAll(key).length, 0);
  // A selected value that no Cocktail has any more still needs a chip to switch it off.
  const valuesOf = (key: FacetKey) => [...new Set([...facets[key], ...applied.getAll(key)])];

  return (
    <div ref={root} className="space-y-3">
      <nav aria-label="Availability" className="flex gap-1 rounded-xl border border-neutral-700 p-1 md:max-w-md">
        {toggle("Makeable Now", true)}
        {toggle("Show All Cocktails", false)}
      </nav>

      <div className="flex flex-wrap gap-2">
        {/* Submitting works as a plain GET before the script has loaded. */}
        <form action="/" method="get" role="search" onSubmit={onSubmit} className="min-w-0 flex-[1_1_16rem]">
          {[...applied]
            .filter(([key]) => key !== "q")
            .map(([key, value], index) => (
              <input key={index} type="hidden" name={key} value={value} />
            ))}
          <input
            type="search"
            name="q"
            value={text}
            maxLength={200}
            onChange={(event) => onType(event.target.value)}
            aria-label="Search cocktails"
            placeholder="Search cocktails, ingredients, or bottle brands..."
            // Smaller placeholder so the whole hint fits 360px; typed text stays 16px (no iOS zoom).
            className={`${field} w-full text-ellipsis placeholder:text-xs sm:placeholder:text-base`}
          />
        </form>
        <select
          aria-label="Sort"
          value={applied.get("sort") ?? "name"}
          onChange={(event) => {
            const value = event.target.value;
            const target = change((next) => (value === "name" ? next.delete("sort") : next.set("sort", value)));
            request(target);
            router.replace(target, { scroll: false });
          }}
          className={`${field} w-full sm:w-auto`}
        >
          {SORTS.map(([value, label]) => (
            <option key={value} value={value}>
              {label}
            </option>
          ))}
        </select>
      </div>

      {brand !== null && (
        <Link
          {...barLink(change((next) => next.delete("brand")))}
          aria-label={`Clear brand filter ${brand}`}
          className={chipOn}
        >
          Brand: {brand} ✕
        </Link>
      )}

      {FACETS.some(([key]) => valuesOf(key).length > 0) && (
        <details className="rounded-xl border border-neutral-800">
          <summary className="flex min-h-[44px] cursor-pointer items-center px-3 text-sm font-medium">
            Filters{activeCount > 0 && ` (${activeCount} active)`}
          </summary>
          <div className="space-y-3 px-3 pb-3">
            {FACETS.map(([key, title]) =>
              valuesOf(key).length === 0 ? null : (
                <div key={key} role="group" aria-label={title} className="space-y-1">
                  <p className="text-xs text-neutral-400 uppercase">{title}</p>
                  <div className="flex flex-wrap gap-2">
                    {valuesOf(key).map((value) => {
                      const chosen = applied.getAll(key);
                      const on = chosen.includes(value);
                      return (
                        <Link
                          key={value}
                          {...barLink(
                            change((next) => {
                              next.delete(key);
                              const values = on ? chosen.filter((other) => other !== value) : [...chosen, value];
                              for (const each of values) next.append(key, each);
                            }),
                          )}
                          aria-current={on ? "true" : undefined}
                          className={on ? chipOn : chipOff}
                        >
                          {value}
                        </Link>
                      );
                    })}
                  </div>
                </div>
              ),
            )}
          </div>
        </details>
      )}
    </div>
  );
}
