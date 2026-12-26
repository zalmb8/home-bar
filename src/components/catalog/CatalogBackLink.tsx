"use client";

import Link from "next/link";
import { useEffect, type ReactNode } from "react";

import { isPlainClick, previousEntryIsCatalog, recordArrival } from "./catalog-origin";

/** A link to "/" that goes back instead when the catalog is the previous page. */
export function CatalogBackLink({ className, children }: { className: string; children: ReactNode }) {
  useEffect(() => recordArrival(window.location.pathname), []);
  return (
    <Link
      href="/"
      prefetch={false}
      className={className}
      onClick={(event) => {
        if (!isPlainClick(event) || !previousEntryIsCatalog(window.location.pathname)) return;
        event.preventDefault();
        window.history.back();
      }}
    >
      {children}
    </Link>
  );
}
