// The few catalog-only class strings; everything else comes from `@/components/ui`.
export const textLink =
  "inline-flex min-h-[44px] min-w-[44px] items-center justify-center gap-1 rounded-lg px-2 text-center text-sm font-medium " +
  "underline underline-offset-4 hover:bg-surface-raised active:bg-surface-pressed " +
  "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent";
export const noticeClass = "rounded-xl border border-warn-border bg-warn-tint p-3 text-sm";

export const stockTone = (inStock: boolean) => (inStock ? "ready" : "warn");
export const stockLabel = (inStock: boolean) => (inStock ? "In Stock" : "Out of Stock");
