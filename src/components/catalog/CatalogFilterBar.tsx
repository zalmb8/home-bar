"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState, type FormEvent } from "react";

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
  /** The current query string without `offset`, `notice` or `authError`. */
  search: string;
  makeableOnly: boolean;
  q: string;
  brand: string | null;
  sort: string;
  selected: Record<FacetKey, string[]>;
  facets: Record<FacetKey, string[]>;
}

const href = (search: URLSearchParams) => (search.size > 0 ? `/?${search}` : "/");

const chip =
  "inline-flex min-h-[44px] min-w-[44px] max-w-full items-center justify-center rounded-full border px-3 py-1 text-center text-sm break-words";
const chipOn = `${chip} border-amber-400 bg-amber-400 text-neutral-950`;
const chipOff = `${chip} border-neutral-600 text-neutral-100`;
const field = "min-h-[44px] min-w-0 rounded-lg border border-neutral-600 bg-neutral-900 px-3 text-base";

export function CatalogFilterBar({
  search,
  makeableOnly,
  q,
  brand,
  sort,
  selected,
  facets,
}: CatalogFilterBarProps) {
  const router = useRouter();
  const [text, setText] = useState(q);
  const [shownQ, setShownQ] = useState(q);
  const [sentQ, setSentQ] = useState(q);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);

  // Follow the URL when something else changed it, without overwriting what is being typed.
  if (q !== shownQ) {
    setShownQ(q);
    if (q !== sentQ) {
      setText(q);
      setSentQ(q);
    }
  }

  /** A link target: the current query with one change. Any change restarts from the first page. */
  function change(update: (next: URLSearchParams) => void) {
    const next = new URLSearchParams(search);
    update(next);
    return href(next);
  }

  function pushSearch(value: string) {
    clearTimeout(timer.current);
    const next = new URLSearchParams(location.search);
    if (value.trim()) next.set("q", value);
    else next.delete("q");
    next.delete("offset");
    next.delete("notice");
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

  const toggle = (label: string, value: boolean) => (
    <Link
      href={change((next) => (value ? next.delete("makeableOnly") : next.set("makeableOnly", "false")))}
      replace
      scroll={false}
      prefetch={false}
      aria-current={makeableOnly === value ? "true" : undefined}
      className={`inline-flex min-h-[44px] flex-1 items-center justify-center rounded-lg px-2 text-center text-sm font-medium ${
        makeableOnly === value ? "bg-amber-400 text-neutral-950" : "text-neutral-200"
      }`}
    >
      {label}
    </Link>
  );

  const activeCount = FACETS.reduce((total, [key]) => total + selected[key].length, 0);
  // A selected value that no Cocktail has any more still needs a chip to switch it off.
  const valuesOf = (key: FacetKey) => [...new Set([...facets[key], ...selected[key]])];

  return (
    <div className="space-y-3">
      <nav aria-label="Availability" className="flex gap-1 rounded-xl border border-neutral-700 p-1 md:max-w-md">
        {toggle("Makeable Now", true)}
        {toggle("Show All Cocktails", false)}
      </nav>

      <div className="flex flex-wrap gap-2">
        {/* Submitting works as a plain GET before the script has loaded. */}
        <form action="/" method="get" role="search" onSubmit={onSubmit} className="min-w-0 flex-[1_1_16rem]">
          {[...new URLSearchParams(search)]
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
          value={sort}
          onChange={(event) =>
            router.replace(
              change((next) => (event.target.value === "name" ? next.delete("sort") : next.set("sort", event.target.value))),
              { scroll: false },
            )
          }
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
          href={change((next) => next.delete("brand"))}
          replace
          scroll={false}
          prefetch={false}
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
                      const on = selected[key].includes(value);
                      return (
                        <Link
                          key={value}
                          href={change((next) => {
                            next.delete(key, value);
                            if (!on) next.append(key, value);
                          })}
                          replace
                          scroll={false}
                          prefetch={false}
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
