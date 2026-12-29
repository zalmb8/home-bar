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
          ? "No drinks match your filters."
          : makeableOnly
            ? "No drinks are ready to make with what's on hand."
            : "No drinks have been added yet."}
      </p>
      <div className="flex flex-wrap justify-center gap-2">
        {filtered && link(clearHref, "Clear filters", "primary")}
        {makeableOnly &&
          link(showAllHref, filtered ? "Search all drinks" : "All drinks", filtered ? "secondary" : "primary")}
      </div>
    </section>
  );
}
