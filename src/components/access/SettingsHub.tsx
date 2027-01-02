"use client";

// The Settings place: the less frequent Co-Host pages, the lockdown steps and sign-out.
import Link from "next/link";

import { useSignOut } from "@/components/shell/AppHeader";
import { Button } from "@/components/ui/Button";
import { errorTextClass, surfaceCardClass, textClass } from "@/components/ui/frame";
import { ChevronRightIcon } from "@/components/ui/icons";

const LINKS = [
  ["/admin/tokens", "API Tokens"],
  ["/admin/export", "Backup Export"],
  ["/", "View guest menu"],
] as const;

// The order of "Full household lockdown" in docs/security.md: what can create new access ends first.
const LOCKDOWN = [
  ["/admin/tokens", "Revoke all API Tokens"],
  ["/admin/displays", "Revoke all displays"],
  ["/admin/access#rotate-code", "Rotate the House Code"],
] as const;

export function SettingsHub() {
  const { disabled, error, signOut } = useSignOut();
  return (
    <div className="space-y-4">
      <nav aria-label="Settings pages" className={`${surfaceCardClass} divide-y divide-border-subtle py-1`}>
        {LINKS.map(([href, label]) => (
          <Link key={href} href={href} prefetch={false} className="flex min-h-[44px] items-center justify-between gap-2">
            {label}
            <ChevronRightIcon className="text-ink-muted" />
          </Link>
        ))}
      </nav>
      <section aria-labelledby="lockdown" className={`${surfaceCardClass} space-y-2`}>
        <h2 id="lockdown" className={textClass.heading}>
          Full Household Lockdown
        </h2>
        <p className="text-sm text-ink-muted">
          Work in this order. If a Co-Host device is lost or stolen, first secure its Google account, then end every Home
          Bar sign-in session with signout-all-cohosts (see the security guide).
        </p>
        <ol className="list-decimal pl-5">
          {LOCKDOWN.map(([href, label]) => (
            <li key={href}>
              <Link href={href} prefetch={false} className="inline-flex min-h-[44px] items-center underline">
                {label}
              </Link>
            </li>
          ))}
        </ol>
        <p className="text-sm text-ink-muted">Rotating the House Code also ends every printed guest code.</p>
      </section>
      <div className="space-y-2">
        <Button className="w-full sm:w-auto" disabled={disabled} onClick={signOut}>
          Sign out
        </Button>
        {error && (
          <p role="alert" className={errorTextClass}>
            {error}
          </p>
        )}
      </div>
    </div>
  );
}
