"use client";

// The client-side parts of `CatalogHeader`: unlocked Guest sign-out and the review draft owner sweep.
import { useEffect, useState } from "react";

import { apiFetch, describeFailure, isAlreadySignedOut } from "@/components/access/api";
import { useHydrated } from "@/components/access/ui";
import { sweepForeignReviewDrafts } from "@/components/reviews/review-draft";
import { clearDrafts } from "@/components/shell/AppHeader";
import { Button, errorTextClass } from "@/components/ui";

/** Anything but a same-origin path becomes "/". Browsers read "\" as "/" and drop tabs and newlines. */
export const safeReturnTo = (returnTo: string) =>
  /^\/(?![/\\])/.test(returnTo) && !/[\t\r\n]/.test(returnTo) ? returnTo : "/";

/** Ends the Google session and keeps the Guest Pass. Returns an error message, or null once leaving. */
export async function signOutGuest(returnTo: string): Promise<string | null> {
  const result = await apiFetch("/api/v1/auth/logout", "POST", { clearGuestPass: false });
  // Unless the session is already gone, a failure leaves it alive, so say so.
  if (!result.ok && !isAlreadySignedOut(result)) return `Sign out failed. ${describeFailure(result)}`;
  clearDrafts();
  // A full document load drops client state; the server then renders the Guest Pass view, or the gate.
  location.assign(safeReturnTo(returnTo));
  return null;
}

/** Removes another account's review drafts left in this tab (#263). */
export function ReviewDraftOwnerSweep({ userId }: { userId: string }) {
  useEffect(() => sweepForeignReviewDrafts(userId), [userId]);
  return null;
}

/** Sits in the header's wrapping row, so the error takes a full line below it. */
export function GuestSignOut({ displayName, returnTo }: { displayName: string | null; returnTo: string }) {
  const hydrated = useHydrated();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function signOut() {
    setBusy(true);
    setError(null);
    const failure = await signOutGuest(returnTo);
    if (failure === null) return;
    setBusy(false);
    setError(failure);
  }

  return (
    <>
      <div className="flex min-w-0 flex-1 items-center justify-end gap-2">
        <bdi className="min-w-0 truncate text-sm text-ink-muted">{displayName}</bdi>
        <Button className="shrink-0" disabled={!hydrated} pending={busy} onClick={signOut}>
          Sign out
        </Button>
      </div>
      {error && (
        <p role="alert" className={`${errorTextClass} basis-full`}>
          {error}
        </p>
      )}
    </>
  );
}
