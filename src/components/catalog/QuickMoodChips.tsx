// One-tap flavor chips from the live facet counts, or tags when there are too few flavors (#351).
import { ChipLink } from "@/components/ui";

import { hrefWith } from "./page-guard";
import { ScrollFadeStrip } from "./ScrollFadeStrip";
import type { CatalogFacets, CocktailSort } from "./types";

type Group = "flavorProfile" | "tag";

/** Most drinks first. A selected value stays listed even at 0, so it can be switched off. */
function chipValues(facets: CatalogFacets["tags"], selected: string[]) {
  return facets
    .filter(({ value, count }) => count > 0 || selected.includes(value))
    .sort((a, b) => b.count - a.count || a.value.localeCompare(b.value));
}

export function QuickMoodChips({
  facets,
  selected,
  sort,
}: {
  facets: CatalogFacets;
  selected: Record<Group, string[]>;
  sort: CocktailSort;
}) {
  const offers = (list: CatalogFacets["tags"]) => list.filter(({ count }) => count > 0).length >= 2;
  const group: Group | null = offers(facets.flavorProfiles) ? "flavorProfile" : offers(facets.tags) ? "tag" : null;
  // A choice from the other group (made in the filter sheet) hides the strip.
  if (!group || selected[group === "tag" ? "flavorProfile" : "tag"].length > 0) return null;
  const values = chipValues(group === "tag" ? facets.tags : facets.flavorProfiles, selected[group]);

  // Tapping a selected value removes it; tapping another switches to it.
  const href = (value: string) => {
    const search = new URLSearchParams();
    const next = selected[group].includes(value) ? selected[group].filter((other) => other !== value) : [value];
    for (const item of next) search.append(group, item);
    if (sort !== "name") search.set("sort", sort);
    return hrefWith("/", search);
  };

  return (
    // The vertical padding keeps the focus ring inside the scrolling box.
    <ScrollFadeStrip
      as="nav"
      aria-label={group === "tag" ? "Quick tags" : "Quick flavors"}
      data-testid="quick-mood-chips"
      className="-mx-4 -mt-1 flex scroll-px-4 gap-2 overflow-x-auto px-4 pt-1"
    >
      {values.map(({ value }) => (
        <ChipLink
          key={value}
          href={href(value)}
          replace
          scroll={false}
          prefetch={false}
          selected={selected[group].includes(value)}
          className="min-h-[44px] max-w-none shrink-0 whitespace-nowrap"
        >
          {value}
        </ChipLink>
      ))}
    </ScrollFadeStrip>
  );
}
