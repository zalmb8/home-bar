"use client";

import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";

import { signInHref } from "@/components/access/format";
import { useHydrated } from "@/components/access/ui";
import { Button, buttonClasses, errorTextClass, formatHostDateTime, formatUtcDateTime } from "@/components/ui";
import { registerDraftCleanup } from "@/components/shell/AppHeader";

import { request, type Failure, type Result } from "./api";
import { clearAllCatalogDrafts, clearDraft, readDraft, readDraftMeta, writeDraft } from "./draft-storage";

/** `FORBIDDEN_SCOPE` is what a browser that is also a paired display gets once its Co-Host session ends. */
export const isSignedOut = ({ status, code }: Failure) => status === 401 || code === "FORBIDDEN_SCOPE";

export type Call = <T>(
  path: string,
  method?: string,
  body?: unknown,
  signal?: AbortSignal,
  headers?: Record<string, string>,
) => Promise<Result<T>>;

/**
 * A 403 alone does not say the role was removed: once a session expires and its cookie is cleared, a browser
 * that also holds a Guest Pass is refused the same way. Only the session says which it is.
 */
async function confirmRefusal(refusal: Failure): Promise<Failure> {
  const session = await request<{ user: { isCoHost: boolean } | null }>("/api/v1/auth/session");
  if (session.ok && session.data.user?.isCoHost === false) return refusal;
  if (session.ok && session.data.user === null) {
    return { ...refusal, status: 401, code: "UNAUTHORIZED", message: "Your Co-Host session expired. Sign in again." };
  }
  // Unknown, or still a Co-Host: a plain retryable failure, which keeps the drafts.
  return { ...refusal, status: 503, code: "SERVICE_UNAVAILABLE", message: "" };
}

/** API calls that track a lost session, and wipe drafts once this user is no longer a Co-Host. */
export function useCatalogApi() {
  const [expired, setExpired] = useState(false);
  const [forbidden, setForbidden] = useState(false);
  useEffect(() => registerDraftCleanup(clearAllCatalogDrafts), []);
  const call: Call = useCallback(async <T,>(...args: Parameters<Call>) => {
    const [, method] = args;
    let result = await request<T>(...args);
    if (result.ok) {
      // Guests may read the catalog, so only a successful write proves the Co-Host session is back.
      if (method && method !== "GET") setExpired(false);
      return result;
    }
    if (result.code === "FORBIDDEN_COHOST_REQUIRED") result = await confirmRefusal(result);
    if (result.code === "FORBIDDEN_COHOST_REQUIRED") {
      clearAllCatalogDrafts();
      setForbidden(true);
    } else if (isSignedOut(result)) setExpired(true);
    return result;
  }, []);
  return { call, expired, forbidden };
}

/** The forms unmount with this notice, so nothing can write a draft back. */
export function Guarded({ expired, forbidden, children }: { expired: boolean; forbidden: boolean; children: ReactNode }) {
  if (forbidden) {
    return (
      <div role="alert" className="rounded-xl border border-danger-border bg-danger/12 p-4">
        <p>This account is no longer a Household Co-Host. Unsaved drafts were cleared.</p>
        {/* A full navigation, so the server decides afresh what this account may see. */}
        {/* eslint-disable-next-line @next/next/no-html-link-for-pages */}
        <a className={`${buttonClasses()} mt-2`} href="/">
          Go to the catalog
        </a>
      </div>
    );
  }
  return (
    <>
      {expired && (
        <div role="alert" className="rounded-xl border border-warn-border bg-warn-tint p-4">
          <p>Your Co-Host session expired. Sign in with Google to continue where you left off.</p>
          <a className={`${buttonClasses()} mt-2`} href={signInHref(location.pathname)}>
            Sign in with Google
          </a>
        </div>
      )}
      {children}
    </>
  );
}

/**
 * Form state mirrored to `sessionStorage` while it differs from `baseline`. The initial state reads
 * storage, so only mount the form on the client (never in server HTML). `updatedAt` is that of the
 * server record behind `baseline`.
 *
 * While `saving`, a value back at `baseline` stays in an existing draft: the save may replace the record.
 */
export function useDraft<T extends object>(key: string, baseline: T, updatedAt?: string, saving = false) {
  const [stored] = useState(() => readDraft<T>(key));
  const [meta] = useState(() => readDraftMeta(key));
  const [initial, setInitial] = useState(() => baseline);
  // A restored draft keeps the version it was started from, however often it is restored.
  const [base, setBase] = useState(() => (stored ? meta.baseUpdatedAt : updatedAt));
  const [value, setValue] = useState<T>(() => ({ ...initial, ...stored }));
  const [mounted] = useState(() => value);
  const [restored, setRestored] = useState(stored !== null);

  // Read through a ref, so that a save starting or ending does not rewrite the draft and its `savedAt`.
  const savingRef = useRef(saving);
  useLayoutEffect(() => {
    savingRef.current = saving;
  });

  useEffect(() => {
    // Restoring is not an edit, so it leaves the stored draft and its timestamp alone. That draft may match
    // the record: a revert whose save, sent by an earlier form, has not answered.
    if (stored && value === mounted) return;
    if (JSON.stringify(value) === JSON.stringify(initial)) {
      // With no draft stored, nothing was changed, so there is no revert to keep.
      if (savingRef.current && readDraft(key) !== null) writeDraft(key, value, base);
      else clearDraft(key);
    } else writeDraft(key, value, base);
  }, [key, value, initial, base, stored, mounted]);

  // A save that ended without replacing the record leaves such a draft with nothing to say.
  useEffect(() => {
    if (stored && value === mounted) return;
    if (!saving && JSON.stringify(value) === JSON.stringify(initial)) clearDraft(key);
  }, [key, value, initial, saving, stored, mounted]);

  return {
    value,
    set: (patch: Partial<T>) => setValue((current) => ({ ...current, ...patch })),
    setValue,
    restored,
    savedAt: meta.savedAt,
    stale: !!updatedAt && !!base && Date.parse(updatedAt) > Date.parse(base),
    /**
     * For a save that failed after the form left the screen, where no effect runs: drops the draft if it
     * still holds `latest`, this form's last value, and that matches the record.
     */
    dropReverted: (latest: T) => {
      const last = JSON.stringify(latest);
      if (last === JSON.stringify(initial) && last === JSON.stringify(readDraft(key))) clearDraft(key);
    },
    /** Moves the draft onto a newer server record, without remounting the form. */
    rebase: (next: T, nextUpdatedAt: string) => {
      setInitial(() => next);
      setBase(nextUpdatedAt);
      setRestored(false);
    },
    discard: () => {
      clearDraft(key);
      // The current record, which may be newer than the one the form mounted with.
      setInitial(() => baseline);
      setValue(() => baseline);
      setBase(updatedAt);
      setRestored(false);
    },
  };
}

export function RestoredBanner({
  restored,
  savedAt,
  stale,
  onDiscard,
}: {
  restored: boolean;
  savedAt?: string;
  stale?: boolean;
  onDiscard: () => void;
}) {
  const hydrated = useHydrated();
  if (!restored) return null;
  return (
    <div
      className={`flex flex-wrap items-center justify-between gap-2 rounded-lg border px-3 py-2 ${stale ? "border-warn-border" : "border-border-control"}`}
    >
      <p className="min-w-0 text-sm text-ink-muted">
        Restored unsaved draft
        {savedAt && ` from ${hydrated ? formatHostDateTime(savedAt) : formatUtcDateTime(savedAt)}`}
      </p>
      <Button onClick={onDiscard}>Discard draft</Button>
      {stale && (
        <p role="alert" className="w-full text-sm text-accent-2">
          The saved record changed after this draft was started (photo and stock changes count too). Saving may overwrite
          newer edits; discard the draft to see the current version.
        </p>
      )}
    </div>
  );
}

export function Field({ label, error, children }: { label: string; error?: string; children: ReactNode }) {
  return (
    <div className="min-w-0 space-y-1">
      <label className="block space-y-1 text-sm">
        <span className="block text-ink-muted">{label}</span>
        {children}
      </label>
      {error && <p className={errorTextClass}>{error}</p>}
    </div>
  );
}

interface Page<T> {
  items: T[];
  pagination: { limit: number; offset: number; total: number; hasMore: boolean };
}

const PAGE_SIZE = 50;

/** A server-searched, server-paged list. Changing the search or a filter goes back to the first page. */
export function useCatalogList<T>(endpoint: string, base: Record<string, string>, initial: Page<T>, call: Call) {
  const [text, setText] = useState("");
  const [query, setQuery] = useState({ q: "", filters: {} as Record<string, string>, offset: 0, version: 0 });
  const [page, setPage] = useState(initial);
  const [error, setError] = useState<string | null>(null);
  const [baseParams] = useState(() => base);

  useEffect(() => {
    const timer = setTimeout(() => {
      const q = text.trim();
      // The version bump keeps a cleared search from looking like the untouched server-rendered page.
      setQuery((current) => (current.q === q ? current : { ...current, q, offset: 0, version: current.version + 1 }));
    }, 200);
    return () => clearTimeout(timer);
  }, [text]);

  useEffect(() => {
    // Nothing changed yet: the server rendered this page.
    if (query.version === 0 && !query.q && query.offset === 0 && Object.keys(query.filters).length === 0) return;
    let stale = false;
    const params = new URLSearchParams({
      ...baseParams,
      ...Object.fromEntries(Object.entries(query.filters).filter(([, value]) => value !== "")),
      ...(query.q ? { q: query.q } : {}),
      limit: String(PAGE_SIZE),
      offset: String(query.offset),
    });
    void call<Page<T>>(`${endpoint}?${params}`).then((result) => {
      if (stale) return;
      if (!result.ok) return setError("The list could not be loaded. Please try again.");
      setError(null);
      // A deletion can empty the last page.
      if (result.data.items.length === 0 && query.offset > 0) {
        setQuery((current) => ({ ...current, offset: Math.max(0, current.offset - PAGE_SIZE) }));
      } else setPage(result.data);
    });
    return () => {
      stale = true;
    };
  }, [endpoint, baseParams, query, call]);

  return {
    page,
    setPage,
    error,
    text,
    setText,
    filters: query.filters,
    setFilter: (name: string, value: string) =>
      setQuery((current) => ({
        ...current,
        filters: { ...current.filters, [name]: value },
        offset: 0,
        version: current.version + 1,
      })),
    move: (direction: 1 | -1) =>
      setQuery((current) => ({
        ...current,
        offset: Math.max(0, page.pagination.offset + direction * PAGE_SIZE),
        version: current.version + 1,
      })),
    reload: () => setQuery((current) => ({ ...current, version: current.version + 1 })),
  };
}
