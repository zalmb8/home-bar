"use client";

import type { ComponentProps, FocusEvent } from "react";

/**
 * A browser leaves a partly visible item where it is when it takes keyboard focus, so bring it fully
 * into view, once. Mouse and touch focus never match `:focus-visible`, so they move nothing.
 */
function showFocused({ target }: FocusEvent) {
  if (target.matches(":focus-visible")) target.scrollIntoView({ block: "nearest", inline: "nearest" });
}

/** A `scroll-fade-x` strip (`globals.css`). Its children can stay server-rendered. */
export function ScrollFadeStrip({
  as: Element,
  className,
  ...props
}: Omit<ComponentProps<"nav">, "ref" | "onFocus"> & { as: "nav" | "ul" }) {
  return <Element {...props} className={`scroll-fade-x ${className}`} onFocus={showFocused} />;
}
