"use client";

// Shared Co-Host navigation, sign-out and the client draft-cleanup registry.
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useState } from "react";

import { apiFetch, describeFailure, isAlreadySignedOut } from "@/components/access/api";
import { useHydrated } from "@/components/access/ui";
import { Button } from "@/components/ui/Button";
import { errorTextClass, PAGE_CONTAINER } from "@/components/ui/frame";
import { BottleIcon, GlassIcon, SettingsIcon, TvIcon, UsersIcon } from "@/components/ui/icons";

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

/** The five Co-Host places. Each also owns the other routes that belong to it. */
const PLACES = [
  { href: "/admin/cocktails", label: "Drinks", Icon: GlassIcon, routes: ["/admin/cocktails"] },
  { href: "/admin/inventory", label: "Stock", Icon: BottleIcon, routes: ["/admin/inventory"] },
  { href: "/admin/access", label: "Guests", Icon: UsersIcon, routes: ["/admin/access", "/admin/moderation"] },
  { href: "/admin/promotion", label: "TV", Icon: TvIcon, routes: ["/admin/promotion", "/admin/displays"] },
  { href: "/admin/settings", label: "Settings", Icon: SettingsIcon, routes: ["/admin/settings", "/admin/tokens", "/admin/export"] },
] as const;

const within = (pathname: string, route: string) => pathname === route || pathname.startsWith(`${route}/`);

const focusRing = "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent";

function placeClasses(current: boolean, layout: string) {
  const look = current ? "border-accent/40 bg-accent/15 text-accent" : "border-transparent text-ink-muted hover:text-ink";
  return `min-h-[44px] min-w-[44px] items-center justify-center rounded-lg border font-medium ${layout} ${look} ${focusRing}`;
}

/** The Co-Host sign-out. A failure that leaves the session alive is returned as `error`. */
export function useSignOut() {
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

  return { disabled: !hydrated || busy, error, signOut };
}

/**
 * A slim top bar. From `md` up it holds the places; below that they are a fixed bottom tab bar, and the
 * bar shows `title` as the page's heading.
 */
export function AppHeader({ title }: { title?: string }) {
  const pathname = usePathname() ?? "";
  const { disabled, error, signOut } = useSignOut();
  const places = PLACES.map((place) => ({
    ...place,
    current: place.routes.some((route) => within(pathname, route)),
  }));

  return (
    <>
      <header className="border-b border-border-subtle">
        <div className={PAGE_CONTAINER}>
          <div className="flex min-h-[48px] items-center gap-2 md:min-h-[56px]">
            <h1 className="min-w-0 truncate text-lg font-semibold md:hidden">{title ?? "Home Bar"}</h1>
            <span className="hidden shrink-0 font-semibold md:inline">Home Bar</span>
            <nav aria-label="Co-Host" className="ml-2 hidden items-center gap-1 md:flex">
              {places.map(({ href, label, Icon, current }) => (
                <Link
                  key={href}
                  href={href}
                  prefetch={false}
                  aria-current={current ? "page" : undefined}
                  className={placeClasses(current, "inline-flex gap-1.5 px-2.5 text-sm")}
                >
                  <Icon />
                  {label}
                </Link>
              ))}
            </nav>
            <Link
              href="/"
              prefetch={false}
              className={`ml-auto inline-flex min-h-[44px] shrink-0 items-center rounded-lg text-sm text-ink-muted underline-offset-4 hover:text-ink hover:underline ${focusRing}`}
            >
              Guest menu
            </Link>
            {/* Wrapped, because `Button` sets its own `display`. */}
            <div className="ml-2 hidden md:block">
              <Button disabled={disabled} onClick={signOut}>
                Sign out
              </Button>
            </div>
          </div>
          {error && (
            <p role="alert" className={`${errorTextClass} pb-2`}>
              {error}
            </p>
          )}
        </div>
      </header>
      {/* The height is what `[data-above-host-tabbar]` and the toast offset in `globals.css` clear. */}
      <nav
        aria-label="Co-Host"
        data-host-tabbar
        className="fixed inset-x-0 bottom-0 z-30 grid h-[calc(4rem+env(safe-area-inset-bottom))] grid-cols-5 gap-1 border-t border-border-subtle bg-bg/98 px-1 pt-1 pb-[max(0.25rem,env(safe-area-inset-bottom))] md:hidden print:hidden"
      >
        {places.map(({ href, label, Icon, current }) => (
          <Link
            key={href}
            href={href}
            prefetch={false}
            aria-current={current ? "page" : undefined}
            className={placeClasses(current, "flex flex-col gap-0.5 text-xs")}
          >
            <Icon className="text-xl" />
            {label}
          </Link>
        ))}
      </nav>
    </>
  );
}
