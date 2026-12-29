import { useId } from "react";

import { textClass } from "@/components/ui";

import { CocktailCard } from "./CocktailCard";
import type { CocktailCard as Card } from "./types";

/** Other drinks below a Cocktail's detail. Renders nothing when there are none. */
export function RelatedDrinksSection({ title, drinks }: { title: string; drinks: Card[] }) {
  const headingId = useId();
  if (drinks.length === 0) return null;
  return (
    <section aria-labelledby={headingId} className="space-y-2">
      <h2 id={headingId} className={textClass.heading}>
        {title}
      </h2>
      <ul className="grid grid-cols-2 gap-2.5 sm:gap-3 md:grid-cols-4">
        {drinks.map((drink) => (
          <li key={drink.id} className="min-w-0">
            <CocktailCard card={drink} eager={false} />
          </li>
        ))}
      </ul>
    </section>
  );
}
