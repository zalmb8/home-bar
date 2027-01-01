"use client";

import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";

import {
  Button,
  buttonClasses,
  CheckIcon,
  CopyIcon,
  formatHostDateTime,
  formatUtcDateTime,
  inputFieldClass,
  SegmentedControl,
  textClass,
} from "@/components/ui";

import { apiFetch, describeFailure, isSessionExpired, type ApiResult } from "./api";
import { signInHref } from "./format";

const subscribeNever = () => () => {};
/** False in server HTML, so controls stay disabled until their handlers exist. */
export const useHydrated = () => useSyncExternalStore(subscribeNever, () => true, () => false);

/** Server and first client render agree (UTC); the viewer's local time follows. */
export function LocalTime({ iso }: { iso: string }) {
  const hydrated = useHydrated();
  return <time dateTime={iso}>{hydrated ? formatHostDateTime(iso) : formatUtcDateTime(iso)}</time>;
}

export function SessionExpiredBanner({ expired }: { expired: boolean }) {
  if (!expired) return null;
  return (
    <div role="alert" className="rounded-xl border border-warn-border bg-warn-tint p-4">
      <p>Session expired — please sign in again</p>
      <a className={`${buttonClasses()} mt-2`} href={signInHref(location.pathname + location.search)}>
        Sign in again
      </a>
    </div>
  );
}

/** Calls the API, remembering whether the Co-Host session has ended. */
export function useAdminApi() {
  const [expired, setExpired] = useState(false);
  const call = useCallback(async <T,>(path: string, method?: string, body?: unknown): Promise<ApiResult<T>> => {
    const result = await apiFetch<T>(path, method, body);
    if (!result.ok && isSessionExpired(result)) setExpired(true);
    return result;
  }, []);
  return { expired, call };
}

/**
 * Copies `value`, or what it resolves to. Without a working Clipboard API it shows the text in a
 * selectable field instead.
 */
export function CopyButton({ value, label }: { value: string | (() => Promise<string | null>); label: string }) {
  const hydrated = useHydrated();
  const [copied, setCopied] = useState(false);
  const [fallback, setFallback] = useState<string | null>(null);
  const [dismissed, setDismissed] = useState(false);
  const copyButton = useRef<HTMLButtonElement>(null);
  // Bumped by each copy and by Dismiss, so a slow, superseded copy cannot bring the field back.
  const attempt = useRef(0);
  const unsupported = hydrated && !navigator.clipboard?.writeText;
  const shown = dismissed ? null : (fallback ?? (unsupported && typeof value === "string" ? value : null));

  async function copy() {
    setDismissed(false);
    const current = ++attempt.current;
    const text = typeof value === "string" ? value : await value();
    if (text === null) return;
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setFallback(null);
    } catch {
      setCopied(false);
      if (current === attempt.current) setFallback(text);
    }
  }

  function dismiss() {
    attempt.current += 1;
    setFallback(null);
    setDismissed(true);
    // The Dismiss button unmounts, so keep keyboard focus next to it.
    copyButton.current?.focus();
  }

  return (
    <div className="min-w-0 space-y-2">
      <Button ref={copyButton} disabled={!hydrated} onClick={copy}>
        {copied ? <CheckIcon /> : <CopyIcon />}
        {copied ? "Copied" : label}
      </Button>
      {shown !== null && (
        <div className="space-y-2">
          <label className="block text-sm">
            Select &amp; copy
            <textarea
              readOnly
              rows={2}
              value={shown}
              onFocus={(event) => event.target.select()}
              className={`${inputFieldClass} break-all font-mono`}
            />
          </label>
          <Button onClick={dismiss}>Dismiss</Button>
        </div>
      )}
    </div>
  );
}

const PAGE_SIZE = 20;

interface Page<T> {
  items: T[];
  pagination: { total: number; offset: number; hasMore: boolean };
}

/**
 * A status-filtered, paginated admin list. Changing `generation` hides the rows on screen in the same
 * render and reads them again, for when something has made them all stale.
 */
export function useAdminList<T>(endpoint: string, call: ReturnType<typeof useAdminApi>["call"], generation = 0) {
  const [query, setQuery] = useState({ status: "active", offset: 0, version: 0 });
  const [loaded, setPage] = useState<{ generation: number; data: Page<T> } | null>(null);
  const page = loaded?.generation === generation ? loaded.data : null;
  // Kept with its generation, so that an error from before does not stand in for the new read.
  const [failed, setError] = useState<{ generation: number; message: string } | null>(null);
  const error = failed?.generation === generation ? failed.message : null;

  useEffect(() => {
    let stale = false;
    void call<Page<T>>(`${endpoint}?status=${query.status}&limit=${PAGE_SIZE}&offset=${query.offset}`).then((result) => {
      if (stale) return;
      if (!result.ok) return setError({ generation, message: describeFailure(result) });
      setError(null);
      // A revocation can empty the last page.
      if (result.data.items.length === 0 && query.offset > 0) {
        setQuery((current) => ({ ...current, offset: Math.max(0, current.offset - PAGE_SIZE) }));
      } else setPage({ generation, data: result.data });
    });
    return () => {
      stale = true;
    };
  }, [endpoint, call, query, generation]);

  return {
    page,
    error,
    status: query.status,
    setStatus: (status: string) => {
      setPage(null);
      setQuery((current) => ({ ...current, status, offset: 0 }));
    },
    // Counted from the page on screen, so a failed or repeated tap cannot skip one.
    move: (direction: 1 | -1) => {
      if (!page) return;
      const offset = Math.max(0, page.pagination.offset + direction * PAGE_SIZE);
      setQuery((current) => ({ ...current, offset }));
    },
    reload: () => setQuery((current) => ({ ...current, version: current.version + 1 })),
  };
}

export function StatusTabs({
  options,
  value,
  onChange,
}: {
  options: readonly (readonly [string, string])[];
  value: string;
  onChange: (value: string) => void;
}) {
  return (
    <SegmentedControl
      ariaLabel="Filter by status"
      className="flex-wrap"
      options={options.map(([option, label]) => ({ value: option, label }))}
      value={value}
      onChange={onChange}
    />
  );
}

export function Pager({ page, move }: { page: Page<unknown>; move: (direction: 1 | -1) => void }) {
  const { offset, total, hasMore } = page.pagination;
  if (offset === 0 && !hasMore) return null;
  return (
    <nav aria-label="Pagination" className="flex items-center justify-between gap-2">
      <Button disabled={offset === 0} onClick={() => move(-1)}>
        Previous
      </Button>
      <span className="text-sm text-ink-muted">
        {offset + 1}–{offset + page.items.length} of {total}
      </span>
      <Button disabled={!hasMore} onClick={() => move(1)}>
        Next
      </Button>
    </nav>
  );
}

export interface Column<T> {
  header: string;
  /** Prefixes the value on a stacked card, where there is no header row. */
  labelled?: boolean;
  cell: (item: T) => ReactNode;
}

/** Stacked cards below `md`, a table from `md` up. Roles are explicit because CSS changes the display. */
export function ResponsiveTable<T extends { id: string }>({
  label,
  columns,
  items,
}: {
  label: string;
  columns: Column<T>[];
  items: T[];
}) {
  return (
    <table role="table" aria-label={label} className="block w-full text-left md:table md:border-collapse">
      <thead role="rowgroup" className="hidden md:table-header-group">
        <tr role="row">
          {columns.map((column) => (
            <th key={column.header} role="columnheader" scope="col" className={`p-2 ${textClass.small}`}>
              {column.header}
            </th>
          ))}
        </tr>
      </thead>
      <tbody role="rowgroup" className="block space-y-2 md:table-row-group">
        {items.map((item) => (
          <tr key={item.id} role="row" className={`block md:table-row md:border-t md:border-border-subtle ${rowCard}`}>
            {columns.map((column) => (
              <td
                key={column.header}
                role="cell"
                className="block min-w-0 break-words text-sm md:table-cell md:p-2 md:align-top"
              >
                {column.labelled && <span className="text-ink-muted md:hidden">{column.header}: </span>}
                {column.cell(item)}
              </td>
            ))}
          </tr>
        ))}
      </tbody>
    </table>
  );
}

// Cards below `md`; from `md` up the rows are ruled lines, so no box sits inside a box.
const rowCard = "space-y-2 rounded-xl border border-border-subtle bg-surface p-4 md:rounded-none md:border-x-0 md:border-b-0 md:bg-transparent";
