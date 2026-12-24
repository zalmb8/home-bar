import Link from "next/link";

import { primaryLink, secondaryLink } from "./styles";

export function CatalogEmptyState({
  filtered,
  makeableOnly,
  clearHref,
  showAllHref,
}: {
  filtered: boolean;
  makeableOnly: boolean;
  clearHref: string;
  showAllHref: string;
}) {
  const link = (href: string, label: string, className: string) => (
    <Link href={href} replace prefetch={false} className={className}>
      {label}
    </Link>
  );
  return (
    <section className="space-y-4 rounded-xl border border-neutral-800 bg-neutral-900/60 p-6 text-center">
      <p>
        {filtered
          ? "No cocktails match your filters."
          : makeableOnly
            ? "No cocktails are currently makeable with the on-hand inventory."
            : "No cocktails have been added yet."}
      </p>
      <div className="flex flex-wrap justify-center gap-2">
        {filtered && link(clearHref, "Clear Filters", primaryLink)}
        {makeableOnly &&
          link(showAllHref, filtered ? "Search All Cocktails" : "Show All Cocktails", filtered ? secondaryLink : primaryLink)}
      </div>
    </section>
  );
}
