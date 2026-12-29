"use client";

import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";

import { apiFetch, describeFailure, isSessionExpired, type ApiResult } from "./api";
import { signInHref } from "./format";

const base =
  "inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-lg px-4 py-2 text-sm font-medium disabled:opacity-50";
export const buttonPrimary = `${base} bg-amber-400 text-neutral-950`;
export const buttonSecondary = `${base} border border-neutral-600 text-neutral-100`;
export const buttonDanger = `${base} border border-red-500 text-red-300`;
export const inputClass =
  "block min-h-[44px] w-full min-w-0 rounded-lg border border-neutral-600 bg-neutral-900 px-3 py-2 text-base";
export const cardClass = "space-y-3 rounded-xl border border-neutral-800 bg-neutral-900/60 p-4";
export const errorClass = "text-sm text-red-300";

const subscribeNever = () => () => {};
/** False in server HTML, so controls stay disabled until their handlers exist. */
export const useHydrated = () => useSyncExternalStore(subscribeNever, () => true, () => false);

/** Server and first client render agree (UTC); the viewer's local time follows. */
export function LocalTime({ iso }: { iso: string }) {
  const hydrated = useHydrated();
  return (
    <time dateTime={iso}>
      {hydrated ? new Date(iso).toLocaleString() : `${iso.slice(0, 16).replace("T", " ")} UTC`}
    </time>
  );
}

export function SessionExpiredBanner({ expired }: { expired: boolean }) {
  if (!expired) return null;
  return (
    <div role="alert" className="rounded-lg border border-amber-500 bg-amber-950 p-3">
      <p>Session expired — please sign in again</p>
      <a className={`${buttonPrimary} mt-2`} href={signInHref(location.pathname + location.search)}>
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

export function Modal({
  title,
  onDismiss,
  dismissable = true,
  children,
}: {
  title: string;
  onDismiss: () => void;
  dismissable?: boolean;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = ref.current;
    if (dialog && !dialog.open) dialog.showModal();
  }, []);
  return (
    <dialog
      ref={ref}
      aria-label={title}
      onCancel={(event) => {
        event.preventDefault();
        if (dismissable) onDismiss();
      }}
      // A browser may close the dialog despite preventDefault (repeated Escape).
      onClose={() => (dismissable ? onDismiss() : ref.current?.showModal())}
      className="m-auto w-[calc(100%-2rem)] max-w-md space-y-3 rounded-xl border-2 border-amber-400 bg-neutral-950 p-4 text-neutral-100 backdrop:bg-black/80"
    >
      <h2 className="wrap-anywhere text-lg font-semibold">{title}</h2>
      {children}
    </dialog>
  );
}

export function ConfirmModal({
  title,
  confirmLabel,
  busy,
  onConfirm,
  onCancel,
  children,
}: {
  title: string;
  confirmLabel: string;
  busy: boolean;
  onConfirm: () => void;
  onCancel: () => void;
  children: ReactNode;
}) {
  return (
    <Modal title={title} onDismiss={onCancel} dismissable={!busy}>
      {children}
      <div className="flex flex-wrap justify-end gap-2">
        <button type="button" className={buttonSecondary} disabled={busy} onClick={onCancel}>
          Cancel
        </button>
        <button type="button" className={buttonDanger} disabled={busy} onClick={onConfirm}>
          {confirmLabel}
        </button>
      </div>
    </Modal>
  );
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
      <button ref={copyButton} type="button" className={buttonSecondary} disabled={!hydrated} onClick={copy}>
        {copied ? "Copied" : label}
      </button>
      {shown !== null && (
        <div className="space-y-2">
          <label className="block text-sm">
            Select &amp; copy
            <textarea
              readOnly
              rows={2}
              value={shown}
              onFocus={(event) => event.target.select()}
              className={`${inputClass} break-all font-mono`}
            />
          </label>
          <button type="button" className={buttonSecondary} onClick={dismiss}>
            Dismiss
          </button>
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

/** A status-filtered, paginated admin list. */
export function useAdminList<T>(endpoint: string, call: ReturnType<typeof useAdminApi>["call"]) {
  const [query, setQuery] = useState({ status: "active", offset: 0, version: 0 });
  const [page, setPage] = useState<Page<T> | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let stale = false;
    void call<Page<T>>(`${endpoint}?status=${query.status}&limit=${PAGE_SIZE}&offset=${query.offset}`).then((result) => {
      if (stale) return;
      if (!result.ok) return setError(describeFailure(result));
      setError(null);
      // A revocation can empty the last page.
      if (result.data.items.length === 0 && query.offset > 0) {
        setQuery((current) => ({ ...current, offset: Math.max(0, current.offset - PAGE_SIZE) }));
      } else setPage(result.data);
    });
    return () => {
      stale = true;
    };
  }, [endpoint, call, query]);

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
    <div role="group" aria-label="Filter by status" className="flex flex-wrap gap-2">
      {options.map(([option, label]) => (
        <button
          key={option}
          type="button"
          aria-pressed={value === option}
          className={value === option ? buttonPrimary : buttonSecondary}
          onClick={() => onChange(option)}
        >
          {label}
        </button>
      ))}
    </div>
  );
}

export function Pager({ page, move }: { page: Page<unknown>; move: (direction: 1 | -1) => void }) {
  const { offset, total, hasMore } = page.pagination;
  if (offset === 0 && !hasMore) return null;
  return (
    <nav aria-label="Pagination" className="flex items-center justify-between gap-2">
      <button type="button" className={buttonSecondary} disabled={offset === 0} onClick={() => move(-1)}>
        Previous
      </button>
      <span className="text-sm text-neutral-400">
        {offset + 1}–{offset + page.items.length} of {total}
      </span>
      <button type="button" className={buttonSecondary} disabled={!hasMore} onClick={() => move(1)}>
        Next
      </button>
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
            <th key={column.header} role="columnheader" scope="col" className="p-2 text-sm text-neutral-400">
              {column.header}
            </th>
          ))}
        </tr>
      </thead>
      <tbody role="rowgroup" className="block space-y-2 md:table-row-group">
        {items.map((item) => (
          <tr key={item.id} role="row" className={`block md:table-row md:border-t md:border-neutral-800 ${rowCard}`}>
            {columns.map((column) => (
              <td
                key={column.header}
                role="cell"
                className="block min-w-0 break-words text-sm md:table-cell md:p-2 md:align-top"
              >
                {column.labelled && <span className="text-neutral-400 md:hidden">{column.header}: </span>}
                {column.cell(item)}
              </td>
            ))}
          </tr>
        ))}
      </tbody>
    </table>
  );
}

const rowCard = "space-y-2 rounded-xl border border-neutral-800 bg-neutral-900/60 p-4 md:rounded-none md:bg-transparent";
