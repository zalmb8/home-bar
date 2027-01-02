"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import type { ReactNode } from "react";

import { AppHeader } from "@/components/shell/AppHeader";
import { SegmentedNav } from "@/components/ui/Controls";
import { PAGE_CONTAINER, textClass } from "@/components/ui/frame";
import { ArrowLeftIcon } from "@/components/ui/icons";

const GUEST_VIEWS = [
  ["/admin/access", "Invite"],
  ["/admin/moderation", "Reviews"],
] as const;

export function AdminShell({ title, ready, children }: { title: string; ready: boolean; children?: ReactNode }) {
  const pathname = usePathname() ?? "";
  const guests = GUEST_VIEWS.some(([href]) => href === pathname);

  return (
    <>
      <AppHeader title={title} />
      {/* The bottom padding clears the mobile tab bar, which is hidden while a recipe is being edited. */}
      <main className={`${PAGE_CONTAINER} space-y-4 pt-4 pb-24 max-md:has-data-hide-host-tabbar:pb-4 md:pb-6`}>
        {guests && (
          <SegmentedNav
            ariaLabel="Guests views"
            options={GUEST_VIEWS.map(([href, label]) => ({ href, label, current: href === pathname }))}
          />
        )}
        {(pathname === "/admin/tokens" || pathname === "/admin/export") && (
          <Link
            href="/admin/settings"
            prefetch={false}
            className="inline-flex md:-mb-2 min-h-[44px] items-center gap-1.5 text-sm text-ink-muted underline-offset-4 hover:text-ink hover:underline"
          >
            <ArrowLeftIcon />
            Settings
          </Link>
        )}
        {/* Below `md` the header carries the heading, so only one of the two is ever shown. */}
        <h1 className={`hidden md:block ${textClass.title}`}>{title}</h1>
        {ready ? children : <p role="alert">The service is temporarily unavailable. Please try again shortly.</p>}
      </main>
    </>
  );
}
