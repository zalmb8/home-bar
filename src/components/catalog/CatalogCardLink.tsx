"use client";

import Link from "next/link";
import type { ReactNode } from "react";

import { isPlainClick, markCardTap } from "./catalog-origin";

/** A card's link to its detail page, noting a tap made in the catalog for the page's back link. */
export function CatalogCardLink({ href, className, children }: { href: string; className: string; children: ReactNode }) {
  return (
    <Link
      href={href}
      prefetch={false}
      className={className}
      onClick={(event) => {
        // Cards on a detail page ("Related drinks") do not open from the catalog.
        if (isPlainClick(event) && window.location.pathname === "/") markCardTap(href);
      }}
    >
      {children}
    </Link>
  );
}
