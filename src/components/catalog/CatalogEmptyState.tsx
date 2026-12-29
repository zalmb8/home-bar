import Link from "next/link";

import { buttonClasses, surfaceCardClass } from "@/components/ui";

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
  const link = (href: string, label: string, variant: "primary" | "secondary") => (
    <Link href={href} replace prefetch={false} className={buttonClasses({ variant })}>
      {label}
    </Link>
  );
  return (
    <section className={`${surfaceCardClass} space-y-4 text-center`}>
      <p>
        {filtered
          ? "No cocktails match your filters."
          : makeableOnly
            ? "No cocktails are currently makeable with the on-hand inventory."
            : "No cocktails have been added yet."}
      </p>
      <div className="flex flex-wrap justify-center gap-2">
        {filtered && link(clearHref, "Clear Filters", "primary")}
        {makeableOnly &&
          link(showAllHref, filtered ? "Search All Cocktails" : "Show All Cocktails", filtered ? "secondary" : "primary")}
      </div>
    </section>
  );
}
