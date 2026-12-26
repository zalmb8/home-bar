"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, type ReactNode } from "react";

import { isPlainClick, previousEntryIsCatalog, recordArrival } from "./catalog-origin";

/** A link to "/" that goes back instead when the catalog is the previous page. */
export function CatalogBackLink({ className, children }: { className: string; children: ReactNode }) {
  const ownPath = usePathname();
  useEffect(() => recordArrival(window.location.pathname), []);
  return (
    <Link
      href="/"
      prefetch={false}
      className={className}
      onClick={(event) => {
        if (!isPlainClick(event)) return;
        // Already on the way back, with this page still showing.
        if (window.location.pathname !== ownPath) return event.preventDefault();
        if (!previousEntryIsCatalog()) return;
        event.preventDefault();
        window.history.back();
      }}
    >
      {children}
    </Link>
  );
}
