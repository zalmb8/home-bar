// The shared page frame, type roles and surface styles.

/** Every header and page body uses this, so their left edges line up. */
export const PAGE_CONTAINER = "mx-auto w-full max-w-5xl px-4";

export const textClass = {
  title: "text-2xl font-semibold",
  heading: "text-lg font-semibold",
  body: "text-[15px]",
  small: "text-xs font-medium text-ink-muted",
} as const;

export const surfaceCardClass = "rounded-xl border border-border-subtle bg-surface p-4";

// 16px text stops iOS from zooming into a focused field.
export const inputFieldClass =
  "block min-h-[44px] w-full min-w-0 rounded-lg border border-border-control bg-surface px-3 py-2 text-base text-ink " +
  "placeholder:text-ink-muted focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent";

export const errorTextClass = "text-sm text-danger";
