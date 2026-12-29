"use client";

// Shared Co-Host navigation, sign-out and the client draft-cleanup registry.
import Link from "next/link";
import { useState } from "react";

import { apiFetch, describeFailure, isAlreadySignedOut } from "@/components/access/api";
import { useHydrated } from "@/components/access/ui";
import { Button } from "@/components/ui/Button";
import { errorTextClass, PAGE_CONTAINER } from "@/components/ui/frame";

const cleanups = new Set<() => unknown>();

/** Runs `fn` when the Co-Host signs out. Returns a function that unregisters it. */
export function registerDraftCleanup(fn: () => unknown): () => void {
  cleanups.add(fn);
  return () => {
    cleanups.delete(fn);
  };
}

/** Exported for tests. A callback that throws or rejects never stops the others or the sweep. */
export function clearDrafts() {
  const failed = () => console.warn("A draft cleanup failed during sign-out.");
  for (const cleanup of [...cleanups]) {
    try {
      // Not awaited: sign-out must not wait on a callback that never settles.
      void Promise.resolve(cleanup()).catch(failed);
    } catch {
      failed();
    }
  }
  try {
    for (const key of Object.keys(sessionStorage)) {
      if (key.startsWith("hb_draft:")) sessionStorage.removeItem(key);
    }
  } catch {
    // Storage can be blocked, in which case there are no drafts in it either.
  }
}

const LINKS = [
  ["/admin/cocktails", "Cocktails"],
  ["/admin/inventory", "Inventory"],
  ["/admin/moderation", "Moderation"],
  ["/admin/promotion", "Promotion"],
  ["/admin/access", "Access"],
  ["/admin/displays", "Displays"],
  ["/admin/tokens", "Tokens"],
  ["/admin/export", "Export"],
  ["/", "Home"],
] as const;

export function AppHeader() {
  const hydrated = useHydrated();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function signOut() {
    setBusy(true);
    setError(null);
    const result = await apiFetch("/api/v1/auth/logout", "POST", {});
    // Unless the session is already gone, a failure leaves it alive, so say so.
    if (!result.ok && !isAlreadySignedOut(result)) {
      setBusy(false);
      return setError(`Sign out failed. ${describeFailure(result)}`);
    }
    clearDrafts();
    // eslint-disable-next-line @next/next/no-location-assign-relative-destination -- a full document load drops client state after sign-in changes
    location.assign("/gate");
  }

  return (
    <header className="border-b border-border-subtle py-2">
      <div className={PAGE_CONTAINER}>
        {/* The negative margin cancels the links' padding, so their text starts on the page's left edge. */}
        <nav aria-label="Co-Host" className="-mx-2 flex flex-wrap items-center gap-1">
          {LINKS.map(([href, label]) => (
            <Link
              key={href}
              href={href}
              prefetch={false}
              className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center px-2 text-sm text-ink-muted underline-offset-4 hover:text-ink hover:underline"
            >
              {label}
            </Link>
          ))}
          <Button className="mr-2 ml-auto" disabled={!hydrated || busy} onClick={signOut}>
            Sign out
          </Button>
        </nav>
        {error && (
          <p role="alert" className={errorTextClass}>
            {error}
          </p>
        )}
      </div>
    </header>
  );
}
