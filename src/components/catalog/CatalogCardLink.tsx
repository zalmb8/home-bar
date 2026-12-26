"use client";

import Link from "next/link";
import type { ReactNode } from "react";

import { isPlainClick, markCardTap } from "./catalog-origin";

/** A card's link to its detail page, noting the tap for the page's back link. */
export function CatalogCardLink({ href, className, children }: { href: string; className: string; children: ReactNode }) {
  return (
    <Link
      href={href}
      prefetch={false}
      className={className}
      onClick={(event) => {
        if (isPlainClick(event)) markCardTap(href);
      }}
    >
      {children}
    </Link>
  );
}
